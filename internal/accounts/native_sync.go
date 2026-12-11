package accounts

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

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
			if writeAccountJSONAtomic(dst, doc) == nil {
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
		if c.RefreshToken != "" && curRef != c.RefreshToken && (curRef == "" || len(c.RefreshToken) > 10) {
			tokMap["refresh_token"] = c.RefreshToken
			changed = true
		}
		if c.AccessToken != "" && curAcc == "" {
			tokMap["access_token"] = c.AccessToken
			changed = true
		}
		if c.ExpiryTimestamp > 0 {
			if curExp, _ := tokMap["expiry_timestamp"].(float64); int64(curExp) < c.ExpiryTimestamp && curAcc == c.AccessToken {
				tokMap["expiry_timestamp"] = c.ExpiryTimestamp
				changed = true
			}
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
			if writeAccountJSONAtomic(dst, doc) == nil {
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

func sanitizeAccountFilename(em string) string {
	em = strings.TrimSpace(em)
	em = strings.ReplaceAll(em, "/", "_")
	em = strings.ReplaceAll(em, "\\", "_")
	em = strings.ReplaceAll(em, "..", "_")
	return em
}

func writeAccountJSONAtomic(dst string, doc map[string]any) error {
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", dst, os.Getpid())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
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
	if os.Getenv("ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS") != "1" && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		if h, err := os.UserHomeDir(); err == nil {
			add(h)
		}
	}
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

func parseAnyExpiryTimestamp(v any) int64 {
	switch tv := v.(type) {
	case float64:
		if tv > 1e12 {
			return int64(tv / 1000)
		}
		return int64(tv)
	case int64:
		if tv > 1e12 {
			return tv / 1000
		}
		return tv
	case string:
		s := strings.TrimSpace(tv)
		if s == "" {
			return 0
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.Unix()
		}
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			return t.Unix()
		}
	}
	return 0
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

func extractEmailFromJWT(jwt string) string {
	parts := strings.Split(jwt, ".")
	if len(parts) < 2 {
		return ""
	}
	dec, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		dec, err = base64.StdEncoding.DecodeString(parts[1])
		if err != nil {
			return ""
		}
	}
	var claims struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(dec, &claims) == nil {
		return strings.TrimSpace(claims.Email)
	}
	return ""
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

// decodeUnifiedOAuthProtobuf decodes antigravityUnifiedStateSync.oauthToken base64 protobuf payload.
func decodeUnifiedOAuthProtobuf(outerB64 string) (accessToken, tokenType, refreshToken string, expiry int64) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(outerB64))
	if err != nil {
		return "", "", "", 0
	}
	for _, entry := range parseProtoFields(raw) {
		if entry.wt != 2 {
			continue
		}
		subs := parseProtoFields(entry.data)
		var key, valB64 string
		for _, sub := range subs {
			if sub.fn == 1 && sub.wt == 2 {
				key = string(sub.data)
			} else if sub.fn == 2 && sub.wt == 2 {
				for _, innerSub := range parseProtoFields(sub.data) {
					if innerSub.fn == 1 && innerSub.wt == 2 {
						valB64 = string(innerSub.data)
					}
				}
			}
		}
		if key != "oauthTokenInfoSentinelKey" || valB64 == "" {
			continue
		}
		innerRaw, err := base64.StdEncoding.DecodeString(valB64)
		if err != nil {
			innerRaw, err = base64.RawURLEncoding.DecodeString(valB64)
		}
		if err != nil {
			continue
		}
		for _, f := range parseProtoFields(innerRaw) {
			switch f.fn {
			case 1:
				if f.wt == 2 {
					accessToken = string(f.data)
				}
			case 2:
				if f.wt == 2 {
					tokenType = string(f.data)
				}
			case 3:
				if f.wt == 2 {
					refreshToken = string(f.data)
				}
			case 4:
				if f.wt == 2 {
					for _, ts := range parseProtoFields(f.data) {
						if ts.fn == 1 && ts.wt == 0 {
							expiry = int64(ts.uval)
						}
					}
				}
			}
		}
		break
	}
	return
}

type pbField struct {
	fn   uint64
	wt   uint64
	uval uint64
	data []byte
}

func readPbVarint(b []byte, pos int) (uint64, int, bool) {
	var val uint64
	var shift uint
	for pos < len(b) && shift < 64 {
		c := b[pos]
		pos++
		val |= uint64(c&0x7f) << shift
		if (c & 0x80) == 0 {
			return val, pos, true
		}
		shift += 7
	}
	return 0, pos, false
}

func parseProtoFields(b []byte) []pbField {
	var out []pbField
	pos := 0
	for pos < len(b) {
		tag, next, ok := readPbVarint(b, pos)
		if !ok {
			break
		}
		pos = next
		fn := tag >> 3
		wt := tag & 7
		switch wt {
		case 0:
			v, next2, ok2 := readPbVarint(b, pos)
			if !ok2 {
				return out
			}
			pos = next2
			out = append(out, pbField{fn: fn, wt: wt, uval: v})
		case 2:
			ln, next2, ok2 := readPbVarint(b, pos)
			if !ok2 || next2+int(ln) > len(b) {
				return out
			}
			out = append(out, pbField{fn: fn, wt: wt, data: b[next2 : next2+int(ln)]})
			pos = next2 + int(ln)
		case 1:
			if pos+8 > len(b) {
				return out
			}
			pos += 8
		case 5:
			if pos+4 > len(b) {
				return out
			}
			pos += 4
		default:
			return out
		}
	}
	return out
}

// readSQLiteItemTableKeys extracts specific keys from VS Code/Electron state.vscdb lazily via ReadAt
// without CGo, external binaries, or reading giant multi-MB DBs completely into memory.
func readSQLiteItemTableKeys(dbPath string, wanted []string) (out map[string]string, err error) {
	defer func() {
		if r := recover(); r != nil {
			out = nil
			err = fmt.Errorf("sqlite panic recovered: %v", r)
		}
	}()
	f, err := os.Open(dbPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	fileSize := fi.Size()
	if fileSize < 512 {
		return nil, fmt.Errorf("not sqlite3 file")
	}
	hdr := make([]byte, 100)
	if _, err := f.ReadAt(hdr, 0); err != nil || string(hdr[:16]) != "SQLite format 3\x00" {
		return nil, fmt.Errorf("not sqlite3 file")
	}
	pageSize := int(binary.BigEndian.Uint16(hdr[16:18]))
	if pageSize == 1 {
		pageSize = 65536
	}
	if pageSize < 512 || fileSize < int64(pageSize) {
		return nil, fmt.Errorf("invalid sqlite page size")
	}
	usable := pageSize - int(hdr[20])
	if usable < 480 {
		usable = pageSize
	}

	getPage := func(pageNo uint32) ([]byte, int) {
		if pageNo == 0 {
			return nil, 0
		}
		start := int64(pageNo-1) * int64(pageSize)
		if start < 0 || start+int64(pageSize) > fileSize {
			return nil, 0
		}
		pg := make([]byte, pageSize)
		if _, rErr := f.ReadAt(pg, start); rErr != nil {
			return nil, 0
		}
		hdrOff := 0
		if pageNo == 1 {
			hdrOff = 100
		}
		return pg, hdrOff
	}

	readCellPrefixAndOverflow := func(page []byte, cellPayloadStart int, payloadSize int) (inlinePrefix []byte, ovPage uint32, isComplete bool) {
		x := usable - 35
		if payloadSize <= x {
			if cellPayloadStart+payloadSize > len(page) {
				return nil, 0, false
			}
			return page[cellPayloadStart : cellPayloadStart+payloadSize], 0, true
		}
		m := ((usable - 12) * 32 / 255) - 23
		k := m + ((payloadSize - m) % (usable - 4))
		inLen := m
		if k <= x {
			inLen = k
		}
		if cellPayloadStart+inLen+4 > len(page) {
			return nil, 0, false
		}
		firstOv := binary.BigEndian.Uint32(page[cellPayloadStart+inLen : cellPayloadStart+inLen+4])
		return page[cellPayloadStart : cellPayloadStart+inLen], firstOv, false
	}

	assembleFullPayload := func(inlinePrefix []byte, ovPage uint32, payloadSize int) []byte {
		if ovPage == 0 || len(inlinePrefix) >= payloadSize {
			return inlinePrefix
		}
		buf := make([]byte, 0, payloadSize)
		buf = append(buf, inlinePrefix...)
		visitedOv := map[uint32]bool{}
		for ovPage != 0 && len(buf) < payloadSize && !visitedOv[ovPage] {
			visitedOv[ovPage] = true
			ov, _ := getPage(ovPage)
			if len(ov) < usable {
				break
			}
			nextPage := binary.BigEndian.Uint32(ov[0:4])
			rem := payloadSize - len(buf)
			take := usable - 4
			if rem < take {
				take = rem
			}
			buf = append(buf, ov[4:4+take]...)
			ovPage = nextPage
		}
		return buf
	}

	walkTable := func(rootPage uint32, wantKeySet map[string]bool, fn func(payload []byte)) {
		visited := map[uint32]bool{}
		var dfs func(uint32)
		dfs = func(pno uint32) {
			if pno == 0 || visited[pno] {
				return
			}
			visited[pno] = true
			pg, off := getPage(pno)
			if pg == nil || off+8 > len(pg) {
				return
			}
			pt := pg[off]
			cells := int(binary.BigEndian.Uint16(pg[off+3 : off+5]))
			switch pt {
			case 0x05: // interior table page
				if off+12 > len(pg) {
					return
				}
				ptrBase := off + 12
				for i := 0; i < cells && ptrBase+2*i+2 <= len(pg); i++ {
					cptr := int(binary.BigEndian.Uint16(pg[ptrBase+2*i : ptrBase+2*i+2]))
					if cptr+4 <= len(pg) {
						child := binary.BigEndian.Uint32(pg[cptr : cptr+4])
						dfs(child)
					}
				}
				rightChild := binary.BigEndian.Uint32(pg[off+8 : off+12])
				dfs(rightChild)
			case 0x0d: // leaf table page
				ptrBase := off + 8
				for i := 0; i < cells && ptrBase+2*i+2 <= len(pg); i++ {
					cptr := int(binary.BigEndian.Uint16(pg[ptrBase+2*i : ptrBase+2*i+2]))
					if cptr >= len(pg) {
						continue
					}
					psize, p1, ok1 := readSQLiteVarint(pg, cptr)
					if !ok1 {
						continue
					}
					_, p2, ok2 := readSQLiteVarint(pg, p1)
					if !ok2 || psize <= 0 || psize > 16*1024*1024 {
						continue
					}
					prefix, ovPage, _ := readCellPrefixAndOverflow(pg, p2, int(psize))
					if len(prefix) == 0 {
						continue
					}
					// If filtering by ItemTable keys, inspect inline key (col 0) BEFORE reading overflow pages!
					if wantKeySet != nil {
						kCols := parseSQLiteRecordPrefixKey(prefix)
						if len(kCols) == 0 || !wantKeySet[kCols] {
							continue
						}
					}
					if pl := assembleFullPayload(prefix, ovPage, int(psize)); len(pl) > 0 {
						fn(pl)
					}
				}
			}
		}
		dfs(rootPage)
	}

	var itemRoot uint32
	walkTable(1, nil, func(pl []byte) {
		if itemRoot != 0 {
			return
		}
		cols := parseSQLiteRecord(pl, 5)
		if len(cols) >= 4 && cols[0].str() == "table" && cols[1].str() == "ItemTable" {
			itemRoot = uint32(cols[3].intVal())
		}
	})
	if itemRoot == 0 {
		return nil, fmt.Errorf("ItemTable not found")
	}

	wantSet := map[string]bool{}
	for _, k := range wanted {
		wantSet[k] = true
	}
	out = map[string]string{}
	walkTable(itemRoot, wantSet, func(pl []byte) {
		if len(out) == len(wantSet) {
			return
		}
		cols := parseSQLiteRecord(pl, 2)
		if len(cols) >= 2 {
			k := cols[0].str()
			if wantSet[k] {
				out[k] = cols[1].str()
			}
		}
	})
	return out, nil
}

func parseSQLiteRecordPrefixKey(prefix []byte) string {
	hdrSize, pos, ok := readSQLiteVarint(prefix, 0)
	if !ok || hdrSize <= 0 || int(hdrSize) > len(prefix) {
		return ""
	}
	st0, _, ok2 := readSQLiteVarint(prefix, pos)
	if !ok2 {
		return ""
	}
	sz0 := sqliteSerialLen(uint64(st0))
	start := int(hdrSize)
	if sz0 <= 0 || start+sz0 > len(prefix) {
		return ""
	}
	return string(prefix[start : start+sz0])
}

type sqliteCol struct {
	st   uint64
	data []byte
}

func (c sqliteCol) str() string {
	return string(c.data)
}

func (c sqliteCol) intVal() int64 {
	switch c.st {
	case 8:
		return 0
	case 9:
		return 1
	case 1, 2, 3, 4, 5, 6:
		var v int64
		for _, b := range c.data {
			v = (v << 8) | int64(b)
		}
		return v
	}
	return 0
}

func readSQLiteVarint(b []byte, pos int) (int64, int, bool) {
	var v int64
	for i := 0; i < 9 && pos < len(b); i++ {
		c := b[pos]
		pos++
		if i == 8 {
			v = (v << 8) | int64(c)
			return v, pos, true
		}
		v = (v << 7) | int64(c&0x7f)
		if (c & 0x80) == 0 {
			return v, pos, true
		}
	}
	return 0, pos, false
}

func sqliteSerialLen(st uint64) int {
	switch st {
	case 0, 8, 9:
		return 0
	case 1:
		return 1
	case 2:
		return 2
	case 3:
		return 3
	case 4:
		return 4
	case 5:
		return 6
	case 6, 7:
		return 8
	default:
		if st >= 12 {
			return int((st - 12) / 2)
		}
		return 0
	}
}

func parseSQLiteRecord(pl []byte, maxCols int) []sqliteCol {
	hdrSize, pos, ok := readSQLiteVarint(pl, 0)
	if !ok || hdrSize <= 0 || int(hdrSize) > len(pl) {
		return nil
	}
	var types []uint64
	for pos < int(hdrSize) && len(types) < maxCols {
		st, next, ok2 := readSQLiteVarint(pl, pos)
		if !ok2 {
			return nil
		}
		types = append(types, uint64(st))
		pos = next
	}
	dataPos := int(hdrSize)
	cols := make([]sqliteCol, len(types))
	for i, st := range types {
		sz := sqliteSerialLen(st)
		if dataPos+sz > len(pl) {
			return cols[:i]
		}
		cols[i] = sqliteCol{st: st, data: pl[dataPos : dataPos+sz]}
		dataPos += sz
	}
	return cols
}
