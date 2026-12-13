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
	"regexp"
	"strings"
	"sync"
	"time"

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

func sanitizeProxyURLString(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.User == nil {
		return s
	}
	if _, hasPass := u.User.Password(); hasPass {
		u.User = url.UserPassword(u.User.Username(), "***")
		return u.String()
	}
	return s
}

func sanitizeProxyCfgForClient(cfg map[string]any) map[string]any {
	out := make(map[string]any, len(cfg))
	for k, v := range cfg {
		out[k] = v
	}
	if rawURL, ok := out["url"].(string); ok {
		out["url"] = sanitizeProxyURLString(rawURL)
	}
	return out
}

func readTailLines(filePath string, maxLines int, maxBytes int64) string {
	f, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() <= 0 {
		return ""
	}
	offset := int64(0)
	if st.Size() > maxBytes {
		offset = st.Size() - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return ""
	}
	buf, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil || len(buf) == 0 {
		return ""
	}
	text := string(buf)
	if offset > 0 {
		if nl := strings.IndexByte(text, '\n'); nl >= 0 {
			text = text[nl+1:]
		}
	}
	parts := strings.Split(strings.TrimSpace(text), "\n")
	if maxLines > 0 && len(parts) > maxLines {
		parts = parts[len(parts)-maxLines:]
	}
	return strings.Join(parts, "\n")
}

var (
	reLogSecretToken = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}|\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z_.-]{10,}|1//[0-9A-Za-z_.-]{10,})`)
	reLogQueryKey    = regexp.MustCompile(`(?i)([?&](?:key|api_key|token|access_token|refresh_token)=)[^&\s"']+`)
	reLogURLCreds    = regexp.MustCompile(`(?i)(https?|socks5h?|socks4)://([^/\s:@]+):([^/\s@]+)@`)
)

func sanitizeSensitiveText(s string) string {
	if s == "" {
		return ""
	}
	out := reLogURLCreds.ReplaceAllString(s, "$1://$2:***@")
	out = reLogQueryKey.ReplaceAllString(out, "$1[REDACTED]")
	out = reLogSecretToken.ReplaceAllStringFunc(out, func(m string) string {
		if strings.HasPrefix(strings.ToLower(m), "bearer ") {
			return "Bearer [REDACTED]"
		}
		return "[REDACTED]"
	})
	return out
}

func readProxyCfg() map[string]any {
	cfg := map[string]any{"mode": "auto", "url": ""}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	return cfg
}

var csVerifyCache struct {
	mu      sync.Mutex
	dir     string
	modTime int64
	at      time.Time
	valid   bool
}

func cachedChecksumsValid(ideDir string) bool {
	if ideDir == "" {
		return false
	}
	wb := filepath.Join(ideDir, "resources", "app", "out", "vs", "workbench", "workbench.desktop.main.js")
	var mtime int64
	if st, err := os.Stat(wb); err == nil {
		mtime = st.ModTime().UnixNano()
	}
	csVerifyCache.mu.Lock()
	if csVerifyCache.dir == ideDir && csVerifyCache.modTime == mtime && time.Since(csVerifyCache.at) < 30*time.Second {
		v := csVerifyCache.valid
		csVerifyCache.mu.Unlock()
		return v
	}
	csVerifyCache.mu.Unlock()
	csValid := false
	if res, err := checksums.Verify(ideDir); err == nil && len(res) > 0 {
		csValid = true
		for _, item := range res {
			if !item.Match {
				csValid = false
				break
			}
		}
	}
	csVerifyCache.mu.Lock()
	csVerifyCache.dir = ideDir
	csVerifyCache.modTime = mtime
	csVerifyCache.at = time.Now()
	csVerifyCache.valid = csValid
	csVerifyCache.mu.Unlock()
	return csValid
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
		csValid = cachedChecksumsValid(ideInfo.Dir)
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
		ProxyConfig: sanitizeProxyCfgForClient(readProxyCfg()),
		Accounts:    loadSanitizedAccounts(),
		Job:         s.getJob(),
	}
}
