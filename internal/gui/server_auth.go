package gui

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func isLoopbackHostname(raw string) bool {
	h := strings.TrimSpace(raw)
	if h == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.Trim(strings.ToLower(h), "[]")
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func localOriginGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackHostname(r.Host) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
			http.Error(w, "forbidden cross-site request", http.StatusForbidden)
			return
		}
		if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
			u, err := url.Parse(orig)
			if err != nil || !isLoopbackHostname(u.Hostname()) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		return true
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return false
	}
	return true
}

func (s *Server) checkAuth(w http.ResponseWriter, r *http.Request) bool {
	got := r.Header.Get("X-Turbo-Token")
	if len(got) != len(s.token) || subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return false
	}
	return true
}

type statePayload struct {
	version.Info
	App         any             `json:"app"`
	IDE         any             `json:"ide"`
	Net         netprobe.Report `json:"net"`
	ProxyConfig map[string]any  `json:"proxyConfig"`
	Accounts    []sanitizedAcct `json:"accounts"`
	Job         JobState        `json:"job"`
}

type sanitizedAcct struct {
	Email          string `json:"email"`
	Tier           string `json:"tier,omitempty"`
	VerifyRequired bool   `json:"verifyRequired,omitempty"`
	RateLimited    bool   `json:"rateLimited,omitempty"`
}

func loadSanitizedAccounts() []sanitizedAcct {
	dir := filepath.Join(paths.ConfigDir(), "accounts")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []sanitizedAcct{}
	}
	out := make([]sanitizedAcct, 0, len(entries))
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, ent.Name()))
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		email, _ := doc["email"].(string)
		if email == "" {
			continue
		}
		tier, _ := doc["tier"].(string)
		vr, _ := doc["verifyRequired"].(bool)
		rl, _ := doc["rateLimited"].(bool)
		out = append(out, sanitizedAcct{Email: email, Tier: tier, VerifyRequired: vr, RateLimited: rl})
	}
	return out
}

func readProxyCfg() map[string]any {
	cfg := map[string]any{"mode": "auto", "url": ""}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	return cfg
}

func (s *Server) buildState() statePayload {
	appInfo := paths.DetectApp(s.appOv)
	ideInfo := paths.DetectIDE(s.ideOv)
	appMap := map[string]any{
		"installed": appInfo.Installed,
		"dir":       appInfo.Dir,
		"version":   appInfo.Version,
		"running":   proc.IsAntigravityRunning("app"),
		"patches":   patcher.InspectTarget("app", appInfo.Dir),
	}
	csValid := false
	if ideInfo.Installed {
		if res, err := checksums.Verify(ideInfo.Dir); err == nil && len(res) > 0 {
			csValid = true
			for _, item := range res {
				if !item.Match {
					csValid = false
					break
				}
			}
		}
	}
	ideMap := map[string]any{
		"installed":      ideInfo.Installed,
		"dir":            ideInfo.Dir,
		"version":        ideInfo.Version,
		"running":        proc.IsAntigravityRunning("ide"),
		"patches":        patcher.InspectTarget("ide", ideInfo.Dir),
		"checksumsValid": csValid,
	}
	return statePayload{
		Info:        version.Snapshot(),
		App:         appMap,
		IDE:         ideMap,
		Net:         netprobe.Discover(),
		ProxyConfig: readProxyCfg(),
		Accounts:    loadSanitizedAccounts(),
		Job:         s.getJob(),
	}
}
