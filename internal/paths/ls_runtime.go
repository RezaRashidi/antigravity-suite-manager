package paths

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

// LSRuntimeEndpoint describes an active Antigravity language_server ConnectRPC endpoint.
type LSRuntimeEndpoint struct {
	Port      int    `json:"port"`
	HTTPSPort int    `json:"httpsPort,omitempty"`
	HTTPPort  int    `json:"httpPort,omitempty"`
	CSRFToken string `json:"csrfToken"`
	PID       int    `json:"pid,omitempty"`
	Version   string `json:"lsVersion,omitempty"`
	Source    string `json:"source,omitempty"`
}

// CandidateLSBinaries returns existing Antigravity language_server executable paths across App and IDE installs.
func CandidateLSBinaries() []string {
	var out []string
	seen := map[string]bool{}
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		if seen[clean] {
			return
		}
		if st, err := os.Stat(clean); err == nil && !st.IsDir() {
			seen[clean] = true
			out = append(out, clean)
		}
	}
	add(os.Getenv("ANTIGRAVITY_LS_BINARY"))

	appDir := DetectApp("").Dir
	ideDir := DetectIDE("").Dir
	appRel := []string{
		"resources/bin/language_server",
		"resources/bin/language_server.exe",
		"Contents/Resources/bin/language_server",
	}
	ideRel := []string{
		"resources/app/extensions/antigravity/bin/language_server_linux_x64",
		"resources/app/extensions/antigravity/bin/language_server_linux_x64.bin",
		"resources/app/extensions/antigravity/bin/language_server_linux_arm64",
		"resources/app/extensions/antigravity/bin/language_server_windows_x64.exe",
		"resources/app/extensions/antigravity/bin/language_server_darwin_arm64",
		"resources/app/extensions/antigravity/bin/language_server_darwin_x64",
		"Contents/Resources/app/extensions/antigravity/bin/language_server_darwin_arm64",
		"Contents/Resources/app/extensions/antigravity/bin/language_server_darwin_x64",
	}
	for _, rel := range appRel {
		if appDir != "" {
			add(filepath.Join(appDir, filepath.FromSlash(rel)))
		}
	}
	for _, rel := range ideRel {
		if ideDir != "" {
			add(filepath.Join(ideDir, filepath.FromSlash(rel)))
		}
	}
	if runtime.GOOS != "windows" {
		for _, fallback := range []string{
			"/opt/Antigravity-x64/resources/bin/language_server",
			"/opt/antigravity2/resources/bin/language_server",
			"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64",
			"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64.bin",
		} {
			add(fallback)
		}
	}
	return out
}

// DiscoverLSRuntime locates the active Antigravity language_server port and CSRF token from
// v2.40.0 daemon files (~/.gemini/antigravity/daemon/{hub_*,ls_*}.json) and ConfigDir()/ls_runtime.json.
func DiscoverLSRuntime() (LSRuntimeEndpoint, bool) {
	home := HomeDir()
	var cands []string
	if home != "" {
		daemonDir := filepath.Join(home, ".gemini", "antigravity", "daemon")
		if entries, err := os.ReadDir(daemonDir); err == nil {
			type timed struct {
				path string
				mod  int64
			}
			var found []timed
			for _, ent := range entries {
				name := ent.Name()
				if ent.IsDir() || !strings.HasSuffix(name, ".json") {
					continue
				}
				if !strings.HasPrefix(name, "hub_") && !strings.HasPrefix(name, "ls_") {
					continue
				}
				var mtime int64
				if fi, iErr := ent.Info(); iErr == nil {
					mtime = fi.ModTime().UnixNano()
				}
				found = append(found, timed{path: filepath.Join(daemonDir, name), mod: mtime})
			}
			sort.Slice(found, func(i, j int) bool { return found[i].mod > found[j].mod })
			for _, f := range found {
				cands = append(cands, f.path)
			}
		}
	}
	if cfg := ConfigDir(); cfg != "" {
		cands = append(cands, filepath.Join(cfg, "ls_runtime.json"))
	}

	for _, fp := range cands {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc struct {
			Port      int    `json:"port"`
			HTTPSPort int    `json:"httpsPort"`
			HTTPPort  int    `json:"httpPort"`
			CSRF      string `json:"csrf"`
			CSRFToken string `json:"csrfToken"`
			PID       int    `json:"pid"`
			LSVersion string `json:"lsVersion"`
		}
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		tok := strings.TrimSpace(doc.CSRFToken)
		if tok == "" {
			tok = strings.TrimSpace(doc.CSRF)
		}
		port := doc.Port
		if port <= 0 {
			port = doc.HTTPSPort
		}
		if port <= 0 {
			port = doc.HTTPPort
		}
		if port <= 0 || tok == "" {
			continue
		}
		if doc.PID > 0 && !isLSProcessAlive(doc.PID) {
			continue
		}
		return LSRuntimeEndpoint{
			Port:      port,
			HTTPSPort: doc.HTTPSPort,
			HTTPPort:  doc.HTTPPort,
			CSRFToken: tok,
			PID:       doc.PID,
			Version:   strings.TrimSpace(doc.LSVersion),
			Source:    filepath.Base(fp),
		}, true
	}
	return LSRuntimeEndpoint{}, false
}
