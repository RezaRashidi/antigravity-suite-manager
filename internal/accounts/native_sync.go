package accounts

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// nativeAccountCandidate represents credentials discovered from App/IDE native storage.
type nativeAccountCandidate struct {
	Email           string
	Name            string
	AccessToken     string
	RefreshToken    string
	TokenType       string
	ExpiryTimestamp int64
	IDToken         string
	AuthMethod      string
	SourcePath      string
}

func shouldSkipNativeSyncForIsolatedTest() bool {
	if os.Getenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST") == "1" {
		return false
	}
	if accEnv := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")); accEnv != "" {
		home := filepath.Clean(paths.HomeDir())
		accClean := filepath.Clean(accEnv)
		rel, err := filepath.Rel(home, accClean)
		if err != nil || strings.HasPrefix(rel, "..") {
			return true
		}
	}
	return false
}

// SyncNativeAccounts discovers natively logged-in Antigravity App & IDE accounts
// (jetski-standalone-oauth-token and User/globalStorage/state.vscdb on Linux/Windows)
// and persists missing or updated credentials into the shared accounts directory.
func SyncNativeAccounts() (int, error) {
	if shouldSkipNativeSyncForIsolatedTest() {
		return 0, nil
	}
	dir := AccountsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return 0, err
	}

	existing := map[string]map[string]any{}
	existingFile := map[string]string{}
	hasAnyPrimary := false
	for _, fp := range findAccountFiles() {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		em, _ := doc["email"].(string)
		em = strings.TrimSpace(em)
		if em == "" {
			continue
		}
		k := strings.ToLower(em)
		existing[k] = doc
		existingFile[k] = fp
		if prim, _ := doc["is_primary"].(bool); prim {
			hasAnyPrimary = true
		}
	}

	var candidates []nativeAccountCandidate
	for _, fp := range discoverNativeTokenFiles() {
		if c, ok := parseJetskiTokenFile(fp); ok {
			candidates = append(candidates, c)
		}
	}
	for _, dbp := range discoverNativeVscdbFiles() {
		if c, ok := parseStateVscdbAccount(dbp); ok {
			candidates = append(candidates, c)
		}
	}
	candidates = append(candidates, discoverWindowsCredentialCandidates()...)

	imported := 0
	for _, c := range candidates {
		em := strings.TrimSpace(c.Email)
		if em == "" || !strings.Contains(em, "@") {
			continue
		}
		k := strings.ToLower(em)
		doc, exists := existing[k]
		if !exists {
			doc = map[string]any{
				"email": em,
			}
			if !hasAnyPrimary {
				doc["is_primary"] = true
				hasAnyPrimary = true
			} else {
				doc["is_primary"] = false
			}
			if c.Name != "" {
				doc["name"] = c.Name
			}
			if c.AuthMethod != "" {
				doc["auth_method"] = c.AuthMethod
			} else {
				doc["auth_method"] = "oauth"
			}
			tok := buildTokenMap(c)
			if len(tok) > 0 {
				doc["token"] = tok
			}
			if c.IDToken != "" {
				doc["id_token"] = c.IDToken
			}
			dst := filepath.Join(dir, sanitizeAccountFilename(em)+".json")
			unlock := lockAccountPath(dst)
			wErr := writeJSONFileAtomic(dst, doc)
			unlock()
			if wErr == nil {
				existing[k] = doc
				existingFile[k] = dst
				imported++
			}
			continue
		}

		// Merge new refresh_token / access_token into an existing record if missing or upgraded.
		tokMap, _ := doc["token"].(map[string]any)
		if tokMap == nil {
			tokMap = map[string]any{}
		}
		changed := false
		curRef, _ := tokMap["refresh_token"].(string)
		curAcc, _ := tokMap["access_token"].(string)
		curExp := parseAnyExpiryTimestamp(tokMap["expiry_timestamp"])
		if curExp == 0 {
			curExp = parseAnyExpiryTimestamp(tokMap["expiry"])
		}
		ls, _ := doc["license_status"].(string)
		wasBadAuth := ls == "auth_failed" || ls == "verify_required"
		candFresher := c.ExpiryTimestamp > 0 && (curExp == 0 || c.ExpiryTimestamp > curExp)
		if c.RefreshToken != "" && curRef != c.RefreshToken && (curExp == 0 || candFresher) && (curRef == "" || len(c.RefreshToken) > 10) {
			tokMap["refresh_token"] = c.RefreshToken
			changed = true
		}
		if c.AccessToken != "" && (curAcc == "" || (curAcc != c.AccessToken && (candFresher || (wasBadAuth && curExp == 0)))) {
			tokMap["access_token"] = c.AccessToken
			curAcc = c.AccessToken
			changed = true
		}
		if wasBadAuth && (candFresher || (curExp == 0 && (c.RefreshToken != "" || (c.AccessToken != "" && curAcc != c.AccessToken)))) {
			doc["license_status"] = "ok"
			for _, hk := range []string{"license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "unhealthy_token_fp", "rate_limit_error", "refresh_error"} {
				delete(doc, hk)
			}
			if t, _ := doc["tier"].(string); t == "Auth Required" {
				if tt, _ := doc["tier_type"].(string); tt != "" {
					doc["tier"] = tt
				} else {
					doc["tier"] = "PRO"
				}
			}
			changed = true
		}
		if c.ExpiryTimestamp > 0 && curExp < c.ExpiryTimestamp && (curAcc == c.AccessToken || curAcc == "") {
			tokMap["expiry_timestamp"] = c.ExpiryTimestamp
			changed = true
		}
		if c.Name != "" {
			if prevName, _ := doc["name"].(string); prevName == "" {
				doc["name"] = c.Name
				changed = true
			}
		}
		if changed {
			doc["token"] = tokMap
			dst := existingFile[k]
			if dst == "" {
				dst = filepath.Join(dir, sanitizeAccountFilename(em)+".json")
			}
			unlock := lockAccountPath(dst)
			wErr := writeJSONFileAtomic(dst, doc)
			unlock()
			if wErr == nil {
				imported++
			}
		}
	}
	return imported, nil
}

func buildTokenMap(c nativeAccountCandidate) map[string]any {
	tok := map[string]any{}
	if c.AccessToken != "" {
		tok["access_token"] = c.AccessToken
	}
	if c.RefreshToken != "" {
		tok["refresh_token"] = c.RefreshToken
	}
	if c.TokenType != "" {
		tok["token_type"] = c.TokenType
	} else if c.AccessToken != "" || c.RefreshToken != "" {
		tok["token_type"] = "Bearer"
	}
	if c.ExpiryTimestamp > 0 {
		tok["expiry_timestamp"] = c.ExpiryTimestamp
	}
	return tok
}

func nativeHomes() []string {
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	add(paths.HomeDir())
	return out
}

func nativeConfigRoots() []string {
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	for _, h := range nativeHomes() {
		add(filepath.Join(h, ".config"))
		add(filepath.Join(h, "AppData", "Roaming"))
		add(filepath.Join(h, "AppData", "Local"))
		if runtime.GOOS == "darwin" {
			add(filepath.Join(h, "Library", "Application Support"))
		}
	}
	if os.Getenv("ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS") != "1" && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		add(os.Getenv("APPDATA"))
		add(os.Getenv("LOCALAPPDATA"))
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			add(xdg)
		}
	}
	return out
}

func discoverNativeTokenFiles() []string {
	seen := map[string]bool{}
	var files []string
	addIfExists := func(p string) {
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if seen[c] {
			return
		}
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			seen[c] = true
			files = append(files, c)
		}
	}

	for _, h := range nativeHomes() {
		addIfExists(filepath.Join(h, ".gemini", "jetski-standalone-oauth-token"))
		addIfExists(filepath.Join(h, ".gemini", "antigravity", "jetski-standalone-oauth-token"))
		addIfExists(filepath.Join(h, ".gemini", "antigravity-ide", "jetski-standalone-oauth-token"))
		addIfExists(filepath.Join(h, ".gemini", "antigravity-dev", "jetski-standalone-oauth-token"))
		addIfExists(filepath.Join(h, ".gemide", "jetski-standalone-oauth-token"))
		if gemEnts, gErr := os.ReadDir(filepath.Join(h, ".gemini")); gErr == nil {
			for _, ent := range gemEnts {
				if ent.IsDir() {
					addIfExists(filepath.Join(h, ".gemini", ent.Name(), "jetski-standalone-oauth-token"))
				}
			}
		}
		if ents, err := os.ReadDir(h); err == nil {
			for _, ent := range ents {
				if ent.IsDir() && strings.HasPrefix(ent.Name(), ".") {
					addIfExists(filepath.Join(h, ent.Name(), "jetski-standalone-oauth-token"))
					addIfExists(filepath.Join(h, ent.Name(), ".gemini", "jetski-standalone-oauth-token"))
					addIfExists(filepath.Join(h, ent.Name(), ".gemini", "antigravity", "jetski-standalone-oauth-token"))
				}
			}
		}
	}
	for _, root := range nativeConfigRoots() {
		for _, appName := range []string{"antigravity", "Antigravity", "Antigravity IDE", "antigravity-ide"} {
			addIfExists(filepath.Join(root, appName, "jetski-standalone-oauth-token"))
			addIfExists(filepath.Join(root, appName, "User", "jetski-standalone-oauth-token"))
		}
	}
	return files
}

func discoverNativeVscdbFiles() []string {
	seen := map[string]bool{}
	var files []string
	addIfExists := func(p string) {
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if seen[c] {
			return
		}
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			seen[c] = true
			files = append(files, c)
		}
	}
	for _, root := range nativeConfigRoots() {
		for _, appName := range []string{"Antigravity", "Antigravity IDE", "antigravity", "antigravity-ide"} {
			addIfExists(filepath.Join(root, appName, "User", "globalStorage", "state.vscdb"))
		}
	}
	// Check cloned dot-profile folders (e.g. ~/.ag-work/.config/Antigravity/User/globalStorage/state.vscdb)
	for _, h := range nativeHomes() {
		if ents, err := os.ReadDir(h); err == nil {
			for _, ent := range ents {
				if !ent.IsDir() || !strings.HasPrefix(ent.Name(), ".") {
					continue
				}
				base := filepath.Join(h, ent.Name())
				for _, rel := range []string{
					filepath.Join("User", "globalStorage", "state.vscdb"),
					filepath.Join(".config", "Antigravity", "User", "globalStorage", "state.vscdb"),
					filepath.Join(".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
				} {
					addIfExists(filepath.Join(base, rel))
				}
			}
		}
	}
	return files
}

func parseJetskiTokenFile(fp string) (nativeAccountCandidate, bool) {
	raw, err := os.ReadFile(fp)
	if err != nil {
		return nativeAccountCandidate{}, false
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var obj struct {
		Email        string `json:"email"`
		IDTokenEmail string `json:"id_token_email"`
		Name         string `json:"name"`
		IDToken      string `json:"id_token"`
		AuthMethod   string `json:"auth_method"`
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		ExpiryTS     int64  `json:"expiry_timestamp"`
		ExpiryAny    any    `json:"expiry"`
		Token        *struct {
			Email        string `json:"email"`
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			TokenType    string `json:"token_type"`
			ExpiryTS     int64  `json:"expiry_timestamp"`
			ExpiryAny    any    `json:"expiry"`
		} `json:"token"`
	}
	if json.Unmarshal(raw, &obj) != nil {
		return nativeAccountCandidate{}, false
	}
	em := strings.TrimSpace(obj.Email)
	if em == "" {
		em = strings.TrimSpace(obj.IDTokenEmail)
	}
	if em == "" && obj.Token != nil {
		em = strings.TrimSpace(obj.Token.Email)
	}
	if em == "" && obj.IDToken != "" {
		em = extractEmailFromJWT(obj.IDToken)
	}
	if em == "" {
		return nativeAccountCandidate{}, false
	}
	accTok, refTok, tokType, exp := obj.AccessToken, obj.RefreshToken, obj.TokenType, obj.ExpiryTS
	if exp == 0 && obj.ExpiryAny != nil {
		exp = parseAnyExpiryTimestamp(obj.ExpiryAny)
	}
	if obj.Token != nil {
		if obj.Token.AccessToken != "" {
			accTok = obj.Token.AccessToken
		}
		if obj.Token.RefreshToken != "" {
			refTok = obj.Token.RefreshToken
		}
		if obj.Token.TokenType != "" {
			tokType = obj.Token.TokenType
		}
		if obj.Token.ExpiryTS > 0 {
			exp = obj.Token.ExpiryTS
		} else if obj.Token.ExpiryAny != nil {
			if e := parseAnyExpiryTimestamp(obj.Token.ExpiryAny); e > 0 {
				exp = e
			}
		}
	}
	if accTok == "" && refTok == "" {
		return nativeAccountCandidate{}, false
	}
	if exp > 1e12 {
		exp /= 1000
	}
	return nativeAccountCandidate{
		Email:           em,
		Name:            strings.TrimSpace(obj.Name),
		AccessToken:     accTok,
		RefreshToken:    refTok,
		TokenType:       tokType,
		ExpiryTimestamp: exp,
		IDToken:         obj.IDToken,
		AuthMethod:      obj.AuthMethod,
		SourcePath:      fp,
	}, true
}

func parseStateVscdbAccount(dbPath string) (nativeAccountCandidate, bool) {
	items, err := readSQLiteItemTableKeys(dbPath, []string{
		"antigravityAuthStatus",
		"antigravityUnifiedStateSync.oauthToken",
	})
	if err != nil {
		return nativeAccountCandidate{}, false
	}
	var cand nativeAccountCandidate
	cand.SourcePath = dbPath
	cand.AuthMethod = "oauth"
	if authRaw, ok := items["antigravityAuthStatus"]; ok && authRaw != "" {
		var authObj struct {
			Name   string `json:"name"`
			Email  string `json:"email"`
			APIKey string `json:"apiKey"`
		}
		if json.Unmarshal([]byte(authRaw), &authObj) == nil {
			cand.Email = strings.TrimSpace(authObj.Email)
			cand.Name = strings.TrimSpace(authObj.Name)
			if strings.HasPrefix(authObj.APIKey, "ya29.") {
				cand.AccessToken = authObj.APIKey
			}
		}
	}
	if oauthB64, ok := items["antigravityUnifiedStateSync.oauthToken"]; ok && oauthB64 != "" {
		acc, tokType, ref, exp := decodeUnifiedOAuthProtobuf(oauthB64)
		if acc != "" {
			cand.AccessToken = acc
		}
		if tokType != "" {
			cand.TokenType = tokType
		}
		if ref != "" {
			cand.RefreshToken = ref
		}
		if exp > 0 {
			cand.ExpiryTimestamp = exp
		}
	}
	if cand.Email == "" || (cand.AccessToken == "" && cand.RefreshToken == "") {
		return nativeAccountCandidate{}, false
	}
	return cand, true
}
