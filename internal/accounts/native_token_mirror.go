package accounts

import (
	"bytes"
	"os"
	"path/filepath"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// EnsureHeadlessNativeTokenMirror mirrors ~/.gemini/jetski-standalone-oauth-token-unified
// to ~/.gemini/jetski-standalone-oauth-token when missing, invalid, or older so headless
// Antigravity Language Server instances without D-Bus Keyring stay authenticated across restarts.
func EnsureHeadlessNativeTokenMirror() bool {
	if shouldSkipNativeSyncForIsolatedTest() {
		return false
	}
	mirrored := false
	for _, h := range nativeHomes() {
		gemDir := filepath.Join(h, ".gemini")
		srcPath := filepath.Join(gemDir, "jetski-standalone-oauth-token-unified")
		srcInfo, err := os.Stat(srcPath)
		if err != nil || srcInfo.IsDir() || srcInfo.Size() == 0 {
			continue
		}
		cand, ok := parseJetskiTokenFile(srcPath)
		if !ok {
			continue
		}
		if len(filterSuppressedNativeCandidates([]nativeAccountCandidate{cand})) == 0 {
			continue
		}
		dstPath := filepath.Join(gemDir, "jetski-standalone-oauth-token")
		if dstInfo, dstErr := os.Stat(dstPath); dstErr == nil && !dstInfo.IsDir() && dstInfo.Size() > 0 {
			if _, dstOK := parseJetskiTokenFile(dstPath); dstOK && !srcInfo.ModTime().After(dstInfo.ModTime()) {
				continue
			}
		}
		raw, err := os.ReadFile(srcPath)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		if dstRaw, err := os.ReadFile(dstPath); err == nil && bytes.Equal(dstRaw, raw) {
			continue
		}
		if err := safefs.WriteFileAtomic(dstPath, raw, 0o600); err == nil {
			mirrored = true
		}
	}
	return mirrored
}
