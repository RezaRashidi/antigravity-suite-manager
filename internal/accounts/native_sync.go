package accounts

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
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

func collectNativeCandidates() []nativeAccountCandidate {
	var out []nativeAccountCandidate
	collect := func(paths []string, fn func(string) (nativeAccountCandidate, bool)) {
		for _, p := range paths {
			if c, ok := fn(p); ok {
				out = append(out, c)
			}
		}
	}
	collect(discoverNativeTokenFiles(), parseJetskiTokenFile)
	collect(discoverNativeVscdbFiles(), parseStateVscdbAccount)
	collect(collectGeminiNamedFiles("antigravity_state.pbtxt", false), parseAntigravityStatePbtxt)
	return append(out, discoverWindowsCredentialCandidates()...)
}

// SyncNativeAccounts discovers natively logged-in Antigravity App & IDE accounts
// (jetski-standalone-oauth-token[-unified], antigravity_state.pbtxt, and state.vscdb on Linux/Windows)
// and persists missing or updated credentials into the shared accounts directory.
func SyncNativeAccounts() (int, error) {
	if shouldSkipNativeSyncForIsolatedTest() {
		return 0, nil
	}
	EnsureHeadlessNativeTokenMirror()
	dir := AccountsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return 0, err
	}

	existing, existingFile := map[string]map[string]any{}, map[string]string{}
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
		if em = strings.TrimSpace(em); em == "" {
			continue
		}
		k := strings.ToLower(em)
		existing[k], existingFile[k] = doc, fp
		if prim, _ := doc["is_primary"].(bool); prim {
			hasAnyPrimary = true
		}
	}

	imported := 0
	for _, c := range filterSuppressedNativeCandidates(collectNativeCandidates()) {
		em := strings.TrimSpace(c.Email)
		if em == "" || !strings.Contains(em, "@") {
			continue
		}
		k := strings.ToLower(em)
		doc, exists := existing[k]
		if !exists {
			doc = map[string]any{"email": em, "is_primary": !hasAnyPrimary, "auth_method": nonEmptyOr(c.AuthMethod, "oauth")}
			hasAnyPrimary = true
			if c.Name != "" {
				doc["name"] = c.Name
			}
			if tok := buildTokenMap(c); len(tok) > 0 {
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
				ClearRemovedNativeSuppression(em)
				existing[k], existingFile[k] = doc, dst
				imported++
			}
			continue
		}
		if mergeNativeCandidateIntoDoc(doc, c) {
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

func mergeNativeCandidateIntoDoc(doc map[string]any, c nativeAccountCandidate) bool {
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
		tokMap["access_token"], curAcc, changed = c.AccessToken, c.AccessToken, true
	}
	if wasBadAuth && (candFresher || (curExp == 0 && (c.RefreshToken != "" || (c.AccessToken != "" && curAcc != c.AccessToken)))) {
		doc["license_status"] = "ok"
		for _, hk := range []string{"license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "unhealthy_token_fp", "rate_limit_error", "refresh_error"} {
			delete(doc, hk)
		}
		if t, _ := doc["tier"].(string); t == "Auth Required" {
			tt, _ := doc["tier_type"].(string)
			doc["tier"] = nonEmptyOr(tt, "PRO")
		}
		changed = true
	}
	if c.ExpiryTimestamp > 0 && curExp < c.ExpiryTimestamp && (curAcc == c.AccessToken || curAcc == "") {
		tokMap["expiry_timestamp"] = c.ExpiryTimestamp
		changed = true
	}
	if prevName, _ := doc["name"].(string); c.Name != "" && prevName == "" {
		doc["name"] = c.Name
		changed = true
	}
	if changed {
		doc["token"] = tokMap
	}
	return changed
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
	if h := strings.TrimSpace(paths.HomeDir()); h != "" {
		return []string{filepath.Clean(h)}
	}
	return nil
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
		add(os.Getenv("XDG_CONFIG_HOME"))
	}
	return out
}

func appendExistingFile(files *[]string, seen map[string]bool, p string) {
	if p == "" {
		return
	}
	c := filepath.Clean(p)
	if seen[c] {
		return
	}
	if st, err := os.Stat(c); err == nil && !st.IsDir() {
		seen[c] = true
		*files = append(*files, c)
	}
}

func hiddenHomeDirs(h string) []string {
	ents, err := os.ReadDir(h)
	if err != nil {
		return nil
	}
	var dirs []string
	for _, ent := range ents {
		if ent.IsDir() && strings.HasPrefix(ent.Name(), ".") {
			dirs = append(dirs, filepath.Join(h, ent.Name()))
		}
	}
	return dirs
}

func collectGeminiNamedFiles(filename string, includeRoot bool) []string {
	seen := map[string]bool{}
	var files []string
	for _, h := range nativeHomes() {
		if includeRoot {
			appendExistingFile(&files, seen, filepath.Join(h, ".gemini", filename))
			appendExistingFile(&files, seen, filepath.Join(h, ".gemide", filename))
		}
		for _, sub := range []string{"antigravity", "antigravity-ide", "antigravity-dev"} {
			appendExistingFile(&files, seen, filepath.Join(h, ".gemini", sub, filename))
		}
		if gemEnts, err := os.ReadDir(filepath.Join(h, ".gemini")); err == nil {
			for _, ent := range gemEnts {
				if ent.IsDir() {
					appendExistingFile(&files, seen, filepath.Join(h, ".gemini", ent.Name(), filename))
				}
			}
		}
		if includeRoot {
			for _, base := range hiddenHomeDirs(h) {
				appendExistingFile(&files, seen, filepath.Join(base, filename))
				appendExistingFile(&files, seen, filepath.Join(base, ".gemini", filename))
				appendExistingFile(&files, seen, filepath.Join(base, ".gemini", "antigravity", filename))
			}
		}
	}
	return files
}

func discoverNativeTokenFiles() []string {
	names := []string{"jetski-standalone-oauth-token-unified", "jetski-standalone-oauth-token"}
	seen := map[string]bool{}
	var files []string
	for _, name := range names {
		for _, f := range collectGeminiNamedFiles(name, true) {
			appendExistingFile(&files, seen, f)
		}
		for _, root := range nativeConfigRoots() {
			for _, app := range []string{"antigravity", "Antigravity", "Antigravity IDE", "antigravity-ide"} {
				appendExistingFile(&files, seen, filepath.Join(root, app, name))
				appendExistingFile(&files, seen, filepath.Join(root, app, "User", name))
			}
		}
	}
	return files
}

func discoverNativeVscdbFiles() []string {
	seen := map[string]bool{}
	var files []string
	for _, root := range nativeConfigRoots() {
		for _, app := range []string{"Antigravity", "Antigravity IDE", "antigravity", "antigravity-ide"} {
			appendExistingFile(&files, seen, filepath.Join(root, app, "User", "globalStorage", "state.vscdb"))
		}
	}
	for _, h := range nativeHomes() {
		for _, base := range hiddenHomeDirs(h) {
			for _, rel := range []string{"User", ".config/Antigravity/User", ".config/Antigravity IDE/User"} {
				appendExistingFile(&files, seen, filepath.Join(base, filepath.FromSlash(rel), "globalStorage", "state.vscdb"))
			}
		}
	}
	return files
}

func applyUnifiedOAuthValue(cand *nativeAccountCandidate, val string) {
	if acc, tt, ref, exp := decodeUnifiedOAuthProtobuf(val); acc != "" || ref != "" {
		cand.AccessToken = nonEmptyOr(acc, cand.AccessToken)
		cand.TokenType = nonEmptyOr(tt, cand.TokenType)
		cand.RefreshToken = nonEmptyOr(ref, cand.RefreshToken)
		if exp > 0 {
			cand.ExpiryTimestamp = exp
		}
		return
	}
	if strings.HasPrefix(val, "ya29.") {
		cand.AccessToken = val
	} else if strings.HasPrefix(val, "1//") {
		cand.RefreshToken = val
	}
}

func parseAntigravityStatePbtxt(fp string) (nativeAccountCandidate, bool) {
	f, err := os.Open(fp)
	if err != nil {
		return nativeAccountCandidate{}, false
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, 1024*1024))
	if err != nil || len(raw) == 0 {
		return nativeAccountCandidate{}, false
	}
	cand := nativeAccountCandidate{SourcePath: fp, AuthMethod: "oauth"}
	for _, line := range strings.Split(string(raw), "\n") {
		if idx := strings.IndexByte(line, '#'); idx >= 0 && strings.Count(line[:idx], `"`)%2 == 0 {
			line = line[:idx]
		}
		line = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(line), "}"))
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:colon]))
		val := strings.TrimSpace(line[colon+1:])
		if unq, uErr := strconv.Unquote(val); uErr == nil {
			val = unq
		} else {
			val = strings.Trim(val, `"'`)
		}
		if val = strings.TrimSpace(val); val == "" {
			continue
		}
		switch key {
		case "email", "user_email", "account_email", "last_signed_in_email":
			if strings.Contains(val, "@") && cand.Email == "" {
				cand.Email = val
			}
		case "name", "display_name", "user_name":
			cand.Name = nonEmptyOr(cand.Name, val)
		case "access_token", "oauth_access_token":
			cand.AccessToken = val
		case "refresh_token", "oauth_refresh_token":
			cand.RefreshToken = val
		case "id_token":
			cand.IDToken = val
		case "token_type":
			cand.TokenType = val
		case "expiry_timestamp", "seconds":
			if n, nErr := strconv.ParseInt(val, 10, 64); nErr == nil && n > 0 {
				if n > 1e12 {
					n /= 1000
				}
				cand.ExpiryTimestamp = n
			}
		case "oauth_token", "unified_oauth_token":
			applyUnifiedOAuthValue(&cand, val)
		}
	}
	if cand.Email == "" && cand.IDToken != "" {
		cand.Email = extractEmailFromJWT(cand.IDToken)
	}
	if !strings.Contains(cand.Email, "@") || (cand.AccessToken == "" && cand.RefreshToken == "") {
		return nativeAccountCandidate{}, false
	}
	return cand, true
}

type jetskiTokenFields struct {
	Email        string `json:"email"`
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
	ExpiryTS     int64  `json:"expiry_timestamp"`
	ExpiryAny    any    `json:"expiry"`
}

func parseJetskiTokenFile(fp string) (nativeAccountCandidate, bool) {
	raw, err := os.ReadFile(fp)
	if err != nil {
		return nativeAccountCandidate{}, false
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var obj struct {
		jetskiTokenFields
		IDTokenEmail string             `json:"id_token_email"`
		Name         string             `json:"name"`
		IDToken      string             `json:"id_token"`
		AuthMethod   string             `json:"auth_method"`
		Token        *jetskiTokenFields `json:"token"`
	}
	if json.Unmarshal(raw, &obj) != nil {
		return nativeAccountCandidate{}, false
	}
	em := nonEmptyOr(obj.Email, obj.IDTokenEmail)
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
	if t := obj.Token; t != nil {
		accTok, refTok, tokType = nonEmptyOr(t.AccessToken, accTok), nonEmptyOr(t.RefreshToken, refTok), nonEmptyOr(t.TokenType, tokType)
		if t.ExpiryTS > 0 {
			exp = t.ExpiryTS
		} else if t.ExpiryAny != nil {
			if e := parseAnyExpiryTimestamp(t.ExpiryAny); e > 0 {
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
	return nativeAccountCandidate{Email: em, Name: strings.TrimSpace(obj.Name), AccessToken: accTok, RefreshToken: refTok, TokenType: tokType, ExpiryTimestamp: exp, IDToken: obj.IDToken, AuthMethod: obj.AuthMethod, SourcePath: fp}, true
}

func parseStateVscdbAccount(dbPath string) (nativeAccountCandidate, bool) {
	items, err := readSQLiteItemTableKeys(dbPath, []string{"antigravityAuthStatus", "antigravityUnifiedStateSync.oauthToken"})
	if err != nil {
		return nativeAccountCandidate{}, false
	}
	cand := nativeAccountCandidate{SourcePath: dbPath, AuthMethod: "oauth"}
	if authRaw := items["antigravityAuthStatus"]; authRaw != "" {
		var authObj struct{ Name, Email, APIKey string }
		if json.Unmarshal([]byte(authRaw), &authObj) == nil {
			cand.Email, cand.Name = strings.TrimSpace(authObj.Email), strings.TrimSpace(authObj.Name)
			if strings.HasPrefix(authObj.APIKey, "ya29.") {
				cand.AccessToken = authObj.APIKey
			}
		}
	}
	if oauthB64 := items["antigravityUnifiedStateSync.oauthToken"]; oauthB64 != "" {
		applyUnifiedOAuthValue(&cand, oauthB64)
	}
	if cand.Email == "" || (cand.AccessToken == "" && cand.RefreshToken == "") {
		return nativeAccountCandidate{}, false
	}
	return cand, true
}
