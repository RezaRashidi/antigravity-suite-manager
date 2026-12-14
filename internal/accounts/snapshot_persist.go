package accounts

import (
	"encoding/json"
	"os"
	"strings"
	"time"
)

// SetChatBinding binds cascadeID to email + model safely and invalidates the hot cache.
func SetChatBinding(cascadeID, email, model string) error {
	cid := strings.TrimSpace(cascadeID)
	em := strings.TrimSpace(email)
	mod := strings.TrimSpace(model)
	if cid == "" || em == "" {
		return nil
	}
	if cs := GetCachedStore(); cs != nil && bindingMatches(cs.Bindings[cid], em, mod) {
		return nil
	}
	bindingsMu.Lock()
	defer bindingsMu.Unlock()
	b := readBindingsFile()
	if b == nil {
		b = map[string]any{}
	}
	if bindingMatches(b[cid], em, mod) {
		return nil
	}
	b[cid] = map[string]any{
		"email":      em,
		"model":      mod,
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	if err := writeBindingsFile(b); err != nil {
		return err
	}
	InvalidateCache()
	return nil
}

func bindingMatches(raw any, em, mod string) bool {
	m, ok := raw.(map[string]any)
	if !ok {
		return false
	}
	curEm, _ := m["email"].(string)
	curMod, _ := m["model"].(string)
	return strings.TrimSpace(curEm) == em && strings.TrimSpace(curMod) == mod
}

// PersistUpdatedToken atomically updates token fields inside accounts/<email>.json and invalidates cache.
func PersistUpdatedToken(email, accessToken, refreshToken, clientID string, expiry time.Time) error {
	fp, err := safeAccountFilePath(email)
	if err != nil {
		return err
	}
	unlock := lockAccountPath(fp)
	defer unlock()
	raw, err := os.ReadFile(fp)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	tok, _ := doc["token"].(map[string]any)
	if tok == nil {
		tok = map[string]any{}
	}
	if accessToken != "" {
		tok["access_token"] = accessToken
		doc["access_token"] = accessToken
	}
	if refreshToken != "" {
		tok["refresh_token"] = refreshToken
		doc["refresh_token"] = refreshToken
	}
	if clientID != "" {
		tok["client_id"] = clientID
		doc["client_id"] = clientID
	}
	if !expiry.IsZero() {
		tok["expiry"] = expiry.UTC().Format(time.RFC3339)
		doc["expiry_timestamp"] = expiry.Unix()
	}
	doc["token"] = tok
	delete(doc, "refresh_error")
	return writeJSONFileAtomic(fp, doc)
}
