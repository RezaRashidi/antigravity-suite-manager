package accounts

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

// RawAccountRecord holds in-memory full account metadata including Secret credentials
// (kept off wire responses via redact.Secret) for lock-free proxy hot paths.
type RawAccountRecord struct {
	Email                string
	DisplayEmail         string
	Provider             string
	Label                string
	BaseURL              string
	APIFormat            string
	ProviderPreset       string
	ChatGPTAccountID     string
	CloudAICompanionProj string
	AllowUnauth          bool
	PaidMetered          bool
	IsPrimary            bool
	IsBypassed           bool
	LicenseStatus        string
	AccessToken          redact.Secret
	RefreshToken         redact.Secret
	IDToken              redact.Secret
	APIKey               redact.Secret
	ClientID             string
	AuthMethod           string
	Expiry               time.Time
	ContextWindow        int
	ModelContextWindows  map[string]int
	AvailableModels      []string
	CustomHeaders        map[string]string
	RawDoc               map[string]any
}

// CachedStore is an immutable snapshot swapped atomically for lock-free request routing.
type CachedStore struct {
	Snapshot   Snapshot
	ByID       map[string]*RawAccountRecord
	Ordered    []*RawAccountRecord
	Bindings   map[string]any
	Policy     RouterPolicy
	Order      []string
	LoadedAt   time.Time
	DirStamp   string
	AccountsAt string
}

var (
	liveCachePtr atomic.Pointer[CachedStore]
	liveCacheMu  sync.Mutex
	bindingsMu   sync.Mutex
)

// InvalidateCache clears the lock-free snapshot cache so the next read reloads from disk.
func InvalidateCache() {
	liveCachePtr.Store(nil)
}

func computeAccountsStamp(accDir string) string {
	fi, err := os.Stat(accDir)
	if err != nil {
		return "missing"
	}
	bFi, _ := os.Stat(filepath.Join(accDir, "bindings.json"))
	oFi, _ := os.Stat(filepath.Join(accDir, "account_order.json"))
	pFi, _ := os.Stat(filepath.Join(accDir, "router_policy.json"))
	var b strings.Builder
	b.WriteString(accDir)
	b.WriteByte('|')
	b.WriteString(strconv.FormatInt(fi.ModTime().UnixNano(), 10))
	for _, s := range []os.FileInfo{bFi, oFi, pFi} {
		b.WriteByte('|')
		if s != nil {
			b.WriteString(strconv.FormatInt(s.ModTime().UnixNano(), 10))
		}
	}
	return b.String()
}

// NeedsConsumerAccountTrack reports whether an account uses Antigravity's unified/consumer OAuth track
// requiring X-Aicode-Account-Track: consumer on CloudCode requests.
func NeedsConsumerAccountTrack(rec *RawAccountRecord) bool {
	if rec == nil {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(rec.AuthMethod), "consumer") {
		return true
	}
	if strings.HasPrefix(strings.TrimSpace(rec.ClientID), "884354919052-") {
		return true
	}
	if rec.RawDoc != nil {
		if _, hasUnified := rec.RawDoc["unified"]; hasUnified {
			return true
		}
	}
	return false
}

func cachedStoreValid(cur *CachedStore, accDir, stamp string) bool {
	if cur == nil || cur.AccountsAt != accDir || cur.DirStamp != stamp {
		return false
	}
	ttl := 10 * time.Second
	if len(cur.Snapshot.Accounts) == 0 {
		ttl = 2 * time.Second
	}
	return time.Since(cur.LoadedAt) < ttl
}

// GetCachedStore returns an immutable account/bindings/policy snapshot in ~100ns when warm.
func GetCachedStore() *CachedStore {
	accDir := AccountsDir()
	cur := liveCachePtr.Load()
	stamp := computeAccountsStamp(accDir)
	if cachedStoreValid(cur, accDir, stamp) {
		return cur
	}
	liveCacheMu.Lock()
	defer liveCacheMu.Unlock()
	cur = liveCachePtr.Load()
	if cachedStoreValid(cur, accDir, stamp) {
		return cur
	}
	if !isTestProcess() || os.Getenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST") == "1" {
		if imp, err := SyncNativeAccounts(); err == nil && imp > 0 {
			stamp = computeAccountsStamp(accDir)
		}
	}
	loaded := buildCachedStore(accDir, stamp)
	liveCachePtr.Store(loaded)
	return loaded
}

func buildCachedStore(accDir, stamp string) *CachedStore {
	snap := Snapshot{Bindings: readBindingsFile(), SharedAppIde: true}
	policy := ReadRouterPolicy()
	order := readOrderFile()
	snap.RouterPolicy = policy
	snap.Order = order
	if sh, ok := snap.Bindings["__shared_app_ide"].(bool); ok {
		snap.SharedAppIde = sh
	}
	if act, ok := snap.Bindings["__active_account"].(string); ok {
		snap.ActiveDefault = act
	}
	if actApp, ok := snap.Bindings["__active_app_account"].(string); ok && actApp != "" {
		snap.ActiveApp = actApp
	}
	if actIde, ok := snap.Bindings["__active_ide_account"].(string); ok && actIde != "" {
		snap.ActiveIde = actIde
	}
	orderIdx := map[string]int{}
	for i, em := range order {
		orderIdx[strings.ToLower(em)] = i
	}

	files := findAccountFiles()
	byID := make(map[string]*RawAccountRecord, len(files))
	snap.Accounts = make([]Account, 0, len(files))
	now := time.Now()
	nowMs := now.UnixMilli()
	for _, path := range files {
		rawBytes, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var acc Account
		if json.Unmarshal(rawBytes, &acc) != nil || strings.TrimSpace(acc.Email) == "" {
			continue
		}
		if sanitizeLiveEmail(acc.Email) == "" && !isTestProcess() {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(rawBytes, &doc) != nil || doc == nil {
			continue
		}
		acc.Provider = inferAccountProvider(acc.Provider, acc.Email)
		if acc.RateLimitError != nil && acc.RateLimitError.ExpiresAtMs > 0 && nowMs >= acc.RateLimitError.ExpiresAtMs {
			acc.RateLimitError = nil
		}
		if acc.UnhealthyUntil != "" && isUnhealthyExpired(acc.UnhealthyUntil, now) && !isStickyRestrictionStatus(acc.LicenseStatus) {
			clearSnapshotAccountHealth(&acc)
		}
		if acc.Provider != "" && acc.Provider != "google_oauth" && acc.LicenseStatus == "ok" && strings.HasPrefix(acc.RefreshError, "Refresh failed") {
			acc.RefreshError = ""
		}
		if acc.ModelCount == 0 {
			if arr, ok := doc["available_models"].([]any); ok {
				acc.ModelCount = len(arr)
			}
		}
		snap.Accounts = append(snap.Accounts, acc)
		rec := rawDocToRecord(acc.Email, doc)
		byID[strings.ToLower(acc.Email)] = rec
	}

	slices.SortStableFunc(snap.Accounts, func(a, b Account) int {
		oi, okI := orderIdx[strings.ToLower(a.Email)]
		oj, okJ := orderIdx[strings.ToLower(b.Email)]
		if okI && okJ {
			return cmp.Compare(oi, oj)
		}
		if okI != okJ {
			if okI {
				return -1
			}
			return 1
		}
		if a.IsPrimary != b.IsPrimary {
			if a.IsPrimary {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.Email, b.Email)
	})
	if snap.ActiveDefault == "" && len(snap.Accounts) > 0 {
		for _, a := range snap.Accounts {
			if a.IsPrimary {
				snap.ActiveDefault = a.Email
				break
			}
		}
		if snap.ActiveDefault == "" {
			snap.ActiveDefault = snap.Accounts[0].Email
		}
	}
	if snap.SharedAppIde {
		snap.ActiveApp = snap.ActiveDefault
		snap.ActiveIde = snap.ActiveDefault
	} else {
		if snap.ActiveApp == "" {
			snap.ActiveApp = snap.ActiveDefault
		}
		if snap.ActiveIde == "" {
			snap.ActiveIde = snap.ActiveDefault
		}
	}
	sanitizeSnapshotEmails(&snap)
	snap.RouterOnline = true

	ordered := make([]*RawAccountRecord, 0, len(snap.Accounts))
	for _, a := range snap.Accounts {
		if r, ok := byID[strings.ToLower(a.Email)]; ok {
			ordered = append(ordered, r)
		}
	}
	return &CachedStore{
		Snapshot:   snap,
		ByID:       byID,
		Ordered:    ordered,
		Bindings:   snap.Bindings,
		Policy:     policy,
		Order:      order,
		LoadedAt:   time.Now(),
		DirStamp:   stamp,
		AccountsAt: accDir,
	}
}

func inferAccountProvider(provider, email string) string {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p != "" {
		if p == "codex" {
			return "codex_oauth"
		}
		return p
	}
	low := strings.ToLower(strings.TrimSpace(email))
	switch {
	case strings.HasPrefix(low, "codex-"):
		return "codex_oauth"
	case strings.HasPrefix(low, "openai-key-"):
		return "openai_api_key"
	case strings.HasPrefix(low, "gemini-key-"):
		return "gemini_api_key"
	case strings.HasPrefix(low, "custom-"):
		return "custom_endpoint"
	default:
		return "google_oauth"
	}
}

func rawDocToRecord(email string, doc map[string]any) *RawAccountRecord {
	str := func(k string) string { v, _ := doc[k].(string); return strings.TrimSpace(v) }
	boolVal := func(k string) bool { v, _ := doc[k].(bool); return v }
	prov := inferAccountProvider(str("provider"), email)
	rec := &RawAccountRecord{
		Email:                email,
		DisplayEmail:         str("display_email"),
		Provider:             prov,
		Label:                str("label"),
		BaseURL:              str("base_url"),
		APIFormat:            strings.ToLower(str("api_format")),
		ProviderPreset:       strings.ToLower(str("provider_preset")),
		ChatGPTAccountID:     str("chatgpt_account_id"),
		CloudAICompanionProj: str("cloudaicompanion_project"),
		AllowUnauth:          boolVal("allow_unauthorized"),
		PaidMetered:          boolVal("paid_metered"),
		IsPrimary:            boolVal("is_primary"),
		IsBypassed:           boolVal("is_bypassed"),
		LicenseStatus:        str("license_status"),
		ClientID:             str("client_id"),
		AuthMethod:           str("auth_method"),
		RawDoc:               doc,
	}
	if rec.BaseURL == "" {
		rec.BaseURL = str("api_url")
	}
	if rec.Provider == "" {
		rec.Provider = "google_oauth"
	}
	if k := str("api_key"); k != "" {
		rec.APIKey = redact.Secret(k)
	}
	if tokMap, ok := doc["token"].(map[string]any); ok {
		if a, _ := tokMap["access_token"].(string); a != "" {
			rec.AccessToken = redact.Secret(strings.TrimSpace(a))
		}
		if rf, _ := tokMap["refresh_token"].(string); rf != "" {
			rec.RefreshToken = redact.Secret(strings.TrimSpace(rf))
		}
		if idt, _ := tokMap["id_token"].(string); idt != "" {
			rec.IDToken = redact.Secret(strings.TrimSpace(idt))
		}
		if cid, _ := tokMap["client_id"].(string); cid != "" && rec.ClientID == "" {
			rec.ClientID = strings.TrimSpace(cid)
		}
		if expStr, _ := tokMap["expiry"].(string); expStr != "" {
			if t, err := time.Parse(time.RFC3339, expStr); err == nil {
				rec.Expiry = t
			}
		}
		if rec.Expiry.IsZero() {
			if sec := parseAnyExpiryTimestamp(tokMap["expires_at"]); sec > 0 {
				rec.Expiry = time.Unix(sec, 0)
			} else if sec := parseAnyExpiryTimestamp(tokMap["expiry_timestamp"]); sec > 0 {
				rec.Expiry = time.Unix(sec, 0)
			}
		}
	}
	if rec.AccessToken == "" {
		if a := str("access_token"); a != "" {
			rec.AccessToken = redact.Secret(a)
		}
	}
	if rec.RefreshToken == "" {
		if rf := str("refresh_token"); rf != "" {
			rec.RefreshToken = redact.Secret(rf)
		}
	}
	if rec.Expiry.IsZero() {
		if sec := parseAnyExpiryTimestamp(doc["expires_at"]); sec > 0 {
			rec.Expiry = time.Unix(sec, 0)
		} else if sec := parseAnyExpiryTimestamp(doc["expiry_timestamp"]); sec > 0 {
			rec.Expiry = time.Unix(sec, 0)
		}
	}
	if rec.Expiry.IsZero() && rec.AccessToken.Raw() != "" {
		if dec := decodeJWTPayload(rec.AccessToken.Raw()); len(dec) > 0 {
			var claims struct {
				Exp float64 `json:"exp"`
			}
			if json.Unmarshal(dec, &claims) == nil && claims.Exp > 0 {
				rec.Expiry = time.Unix(int64(claims.Exp), 0)
			}
		}
	}
	if rec.ChatGPTAccountID == "" && (rec.Provider == "codex_oauth" || rec.Provider == "codex") {
		if rec.IDToken.Raw() != "" {
			rec.ChatGPTAccountID = extractCodexAccountIDFromJWT(rec.IDToken.Raw())
		}
		if rec.ChatGPTAccountID == "" && rec.AccessToken.Raw() != "" {
			rec.ChatGPTAccountID = extractCodexAccountIDFromJWT(rec.AccessToken.Raw())
		}
	}
	if cw, ok := doc["context_window"].(float64); ok && cw > 0 {
		rec.ContextWindow = int(cw)
	}
	if mcw, ok := doc["model_context_windows"].(map[string]any); ok && len(mcw) > 0 {
		rec.ModelContextWindows = make(map[string]int, len(mcw))
		for mk, mv := range mcw {
			if vf, okF := mv.(float64); okF && vf > 0 {
				rec.ModelContextWindows[mk] = int(vf)
			}
		}
	}
	for _, mKey := range []string{"available_model_ids", "available_models"} {
		if arr, ok := doc[mKey].([]any); ok && len(arr) > 0 {
			for _, item := range arr {
				if s, _ := item.(string); strings.TrimSpace(s) != "" {
					rec.AvailableModels = append(rec.AvailableModels, strings.TrimSpace(s))
				}
			}
		}
	}
	if ch, ok := doc["custom_headers"].(map[string]any); ok && len(ch) > 0 {
		rec.CustomHeaders = make(map[string]string, len(ch))
		for k, v := range ch {
			if s, ok := v.(string); ok {
				rec.CustomHeaders[k] = s
			}
		}
	}
	// Strip secret keys from RawDoc map so %#v/logging can never expose raw tokens via RawDoc.
	delete(doc, "token")
	delete(doc, "access_token")
	delete(doc, "refresh_token")
	delete(doc, "id_token")
	delete(doc, "api_key")
	delete(doc, "custom_headers")
	return rec
}

// ResolveAccountForCascade picks the active/bound account for cascadeID + clientTarget ("app"|"ide").
func (cs *CachedStore) ResolveAccountForCascade(cascadeID, clientTarget string) (*RawAccountRecord, string) {
	if cs == nil {
		return nil, ""
	}
	var chosenEmail string
	if cascadeID != "" && cs.Bindings != nil {
		if rawB, ok := cs.Bindings[cascadeID]; ok {
			switch v := rawB.(type) {
			case string:
				chosenEmail = strings.TrimSpace(v)
			case map[string]any:
				chosenEmail, _ = v["email"].(string)
				chosenEmail = strings.TrimSpace(chosenEmail)
			}
		}
	}
	if chosenEmail == "" {
		if strings.EqualFold(clientTarget, "ide") && cs.Snapshot.ActiveIde != "" {
			chosenEmail = cs.Snapshot.ActiveIde
		} else if strings.EqualFold(clientTarget, "app") && cs.Snapshot.ActiveApp != "" {
			chosenEmail = cs.Snapshot.ActiveApp
		} else {
			chosenEmail = cs.Snapshot.ActiveDefault
		}
	}
	if chosenEmail != "" {
		if rec, ok := cs.ByID[strings.ToLower(chosenEmail)]; ok {
			return rec, rec.Email
		}
	}
	if len(cs.Ordered) > 0 {
		return cs.Ordered[0], cs.Ordered[0].Email
	}
	return nil, chosenEmail
}
