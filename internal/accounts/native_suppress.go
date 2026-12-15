package accounts

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const removedNativeFileName = "removed_native.json"

type removedNativeEntry struct {
	TokenFPs  []string `json:"token_fps,omitempty"`
	RemovedAt int64    `json:"removed_at"`
}

func removedNativePath() string {
	return filepath.Join(AccountsDir(), removedNativeFileName)
}

func nativeTokenFingerprint(refreshTok, accessTok string) string {
	rt := strings.TrimSpace(refreshTok)
	at := strings.TrimSpace(accessTok)
	if rt == "" && at == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(rt + "\x00" + at))
	return hex.EncodeToString(sum[:])
}

func loadRemovedNativeMap() map[string]removedNativeEntry {
	raw, err := os.ReadFile(removedNativePath())
	if err != nil || len(raw) == 0 {
		return map[string]removedNativeEntry{}
	}
	var m map[string]removedNativeEntry
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return map[string]removedNativeEntry{}
	}
	return m
}

// RecordRemovedNativeSuppression records deleted native account token fingerprints so
// SyncNativeAccounts does not resurrect an explicitly logged-out/removed account from local IDE/App caches.
func RecordRemovedNativeSuppression(email string, tokenFPs []string) {
	k := strings.ToLower(strings.TrimSpace(email))
	if k == "" {
		return
	}
	fpPath := removedNativePath()
	_ = os.MkdirAll(filepath.Dir(fpPath), 0o700)
	unlock := lockAccountPath(fpPath)
	defer unlock()

	m := loadRemovedNativeMap()
	entry := m[k]
	seen := make(map[string]bool, len(entry.TokenFPs)+len(tokenFPs))
	var merged []string
	for _, oldFP := range entry.TokenFPs {
		if oldFP != "" && !seen[oldFP] {
			seen[oldFP] = true
			merged = append(merged, oldFP)
		}
	}
	for _, newFP := range tokenFPs {
		if newFP != "" && !seen[newFP] {
			seen[newFP] = true
			merged = append(merged, newFP)
		}
	}
	if len(merged) > 16 {
		merged = merged[len(merged)-16:]
	}
	entry.TokenFPs = merged
	entry.RemovedAt = time.Now().Unix()
	m[k] = entry
	_ = writeJSONFileAtomic(fpPath, m)
}

// ClearRemovedNativeSuppression removes any native re-import tombstone for email.
func ClearRemovedNativeSuppression(email string) {
	k := strings.ToLower(strings.TrimSpace(email))
	if k == "" {
		return
	}
	fpPath := removedNativePath()
	unlock := lockAccountPath(fpPath)
	defer unlock()

	m := loadRemovedNativeMap()
	if _, ok := m[k]; !ok {
		return
	}
	delete(m, k)
	_ = writeJSONFileAtomic(fpPath, m)
}

func isNativeCandidateSuppressed(c nativeAccountCandidate, store map[string]removedNativeEntry) bool {
	if len(store) == 0 {
		return false
	}
	k := strings.ToLower(strings.TrimSpace(c.Email))
	entry, ok := store[k]
	if !ok {
		return false
	}
	fp := nativeTokenFingerprint(c.RefreshToken, c.AccessToken)
	if fp != "" {
		for _, suppressedFP := range entry.TokenFPs {
			if suppressedFP == fp {
				return true
			}
		}
	}
	if c.ExpiryTimestamp > 0 && entry.RemovedAt > 0 && c.ExpiryTimestamp <= entry.RemovedAt {
		return true
	}
	if fp == "" && entry.RemovedAt > 0 {
		return true
	}
	return false
}

func collectTokenFPsFromDoc(doc map[string]any) []string {
	if doc == nil {
		return nil
	}
	var out []string
	rtTop, _ := doc["refresh_token"].(string)
	atTop, _ := doc["access_token"].(string)
	if fp := nativeTokenFingerprint(rtTop, atTop); fp != "" {
		out = append(out, fp)
	}
	if tokMap, ok := doc["token"].(map[string]any); ok && tokMap != nil {
		rt, _ := tokMap["refresh_token"].(string)
		at, _ := tokMap["access_token"].(string)
		if fp := nativeTokenFingerprint(rt, at); fp != "" {
			out = append(out, fp)
		}
	}
	return out
}

func collectCurrentNativeFPsForEmail(email string) []string {
	if shouldSkipNativeSyncForIsolatedTest() {
		return nil
	}
	var fps []string
	for _, c := range collectNativeCandidates() {
		if strings.EqualFold(strings.TrimSpace(c.Email), email) {
			if fp := nativeTokenFingerprint(c.RefreshToken, c.AccessToken); fp != "" {
				fps = append(fps, fp)
			}
		}
	}
	return fps
}

func filterSuppressedNativeCandidates(cands []nativeAccountCandidate) []nativeAccountCandidate {
	suppressed := loadRemovedNativeMap()
	if len(suppressed) == 0 {
		return cands
	}
	out := make([]nativeAccountCandidate, 0, len(cands))
	for _, c := range cands {
		if isNativeCandidateSuppressed(c, suppressed) {
			continue
		}
		out = append(out, c)
	}
	return out
}
