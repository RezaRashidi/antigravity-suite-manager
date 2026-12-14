// Package checksums verifies and updates Antigravity IDE product.json SHA-256 workbench checksums.
package checksums

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// Result represents one entry check in product.json.
type Result struct {
	File     string `json:"file"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
	Match    bool   `json:"match"`
}

// ComputeFile computes VS Code's standard SHA-256 base64 checksum without '=' padding.
func ComputeFile(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return strings.TrimRight(base64.StdEncoding.EncodeToString(h.Sum(nil)), "="), nil
}

// FindProductJSON locates product.json inside an IDE installation directory.
func FindProductJSON(ideDir string) string {
	if ideDir == "" {
		return ""
	}
	cands := []string{
		filepath.Join(ideDir, "resources", "app", "product.json"),
		filepath.Join(ideDir, "Contents", "Resources", "app", "product.json"),
		filepath.Join(ideDir, "product.json"),
	}
	for _, c := range cands {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return ""
}

func resolveChecksumTarget(outDir, rel string) (string, error) {
	if strings.TrimSpace(rel) == "" || strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("invalid empty checksum path %q", rel)
	}
	nativeRel := filepath.FromSlash(rel)
	if filepath.IsAbs(rel) || filepath.IsAbs(nativeRel) || filepath.VolumeName(nativeRel) != "" || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, "\\") {
		return "", fmt.Errorf("absolute checksum path %q disallowed", rel)
	}
	target := filepath.Join(outDir, nativeRel)
	if !safefs.IsWithinDir(outDir, target) {
		return "", fmt.Errorf("checksum path %q escapes %s", rel, outDir)
	}
	return target, nil
}

// Verify checks all product.json checksums against files in out/.
func Verify(ideDir string) ([]Result, error) {
	prodPath := FindProductJSON(ideDir)
	if prodPath == "" {
		return nil, os.ErrNotExist
	}
	raw, err := os.ReadFile(prodPath)
	if err != nil {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	outDir := filepath.Join(filepath.Dir(prodPath), "out")
	csMap, _ := doc["checksums"].(map[string]any)
	results := make([]Result, 0, len(csMap))
	for rel, expVal := range csMap {
		expStr, _ := expVal.(string)
		target, tErr := resolveChecksumTarget(outDir, rel)
		if tErr != nil {
			return nil, tErr
		}
		actual, err := ComputeFile(target)
		if err != nil {
			results = append(results, Result{File: rel, Expected: expStr, Actual: "", Match: false})
			continue
		}
		results = append(results, Result{
			File:     rel,
			Expected: expStr,
			Actual:   actual,
			Match:    actual == expStr,
		})
	}
	return results, nil
}

// Sync updates mismatched product.json checksums in place (unless dryRun).
func Sync(ideDir string, dryRun bool) (updated int, total int, err error) {
	prodPath := FindProductJSON(ideDir)
	if prodPath == "" {
		return 0, 0, os.ErrNotExist
	}
	raw, err := os.ReadFile(prodPath)
	if err != nil {
		return 0, 0, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return 0, 0, err
	}
	outDir := filepath.Join(filepath.Dir(prodPath), "out")
	csMap, ok := doc["checksums"].(map[string]any)
	if !ok {
		return 0, 0, nil
	}
	total = len(csMap)
	for rel, expVal := range csMap {
		expStr, _ := expVal.(string)
		target, tErr := resolveChecksumTarget(outDir, rel)
		if tErr != nil {
			return updated, total, tErr
		}
		actual, err := ComputeFile(target)
		if err != nil {
			continue
		}
		if actual != expStr {
			csMap[rel] = actual
			updated++
		}
	}
	if updated > 0 && !dryRun {
		doc["checksums"] = csMap
		outBytes, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			return updated, total, err
		}
		outBytes = append(outBytes, '\n')
		if err := safefs.WriteFileAtomic(prodPath, outBytes, 0o644); err != nil {
			return updated, total, err
		}
	}
	return updated, total, nil
}

// FormatSyncSummary returns a clear user-facing summary distinguishing zero-diff verified vs updated checksums.
func FormatSyncSummary(updated, total int) string {
	if total == 0 {
		return "No checksum entries found in product.json"
	}
	if updated == 0 {
		return fmt.Sprintf("All %d/%d checksums valid (up-to-date)", total, total)
	}
	return fmt.Sprintf("Updated %d of %d checksum(s) cleanly", updated, total)
}
