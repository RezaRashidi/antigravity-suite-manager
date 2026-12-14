package gui

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/ncruces/zenity"
)

//go:embed web/index.html
var webFS embed.FS

// JobState tracks active background install/patch/update work for the GUI.
type JobState struct {
	Running   bool   `json:"running"`
	Phase     string `json:"phase"`
	Percent   int    `json:"percent"`
	Message   string `json:"message"`
	Error     string `json:"error,omitempty"`
	UpdatedAt string `json:"updatedAt"`
}

// Server hosts the standalone Antigravity Turbo HTML GUI and loopback control API.
type Server struct {
	token string
	mu    sync.Mutex
	job   JobState
	appOv string
	ideOv string
}

var reValidInstallVersion = regexp.MustCompile(`^(latest|prev|prior|v?[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?)$`)

var allowedInstallHosts = map[string]bool{
	"github.com":                            true,
	"objects.githubusercontent.com":         true,
	"release-assets.githubusercontent.com":  true,
	"github-releases.githubusercontent.com": true,
	"edgedl.me.gvt1.com":                    true,
	"redirector.gvt1.com":                   true,
	"dl.google.com":                         true,
	"storage.googleapis.com":                true,
}

func validateOfficialInstallURL(ctx context.Context, raw string) error {
	clean := strings.TrimSpace(raw)
	if err := netprobe.ValidatePublicHTTPSURL(ctx, clean); err != nil {
		return err
	}
	u, err := url.Parse(clean)
	if err != nil || u.User != nil || !strings.EqualFold(u.Scheme, "https") {
		return fmt.Errorf("invalid install URL")
	}
	host := strings.Trim(strings.ToLower(u.Hostname()), "[]")
	if allowedInstallHosts[host] || strings.HasSuffix(host, ".gvt1.com") || strings.HasSuffix(host, ".googleapis.com") {
		return nil
	}
	return fmt.Errorf("untrusted install URL host %q (expected official Google or GitHub CDN)", host)
}

// NewServer constructs a Turbo GUI control server.
func NewServer(appDirOverride, ideDirOverride string) *Server {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return &Server{
		token: hex.EncodeToString(b),
		appOv: appDirOverride,
		ideOv: ideDirOverride,
	}
}

func (s *Server) setJob(j JobState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	j.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	s.job = j
}

func (s *Server) getJob() JobState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.job
}

func (s *Server) startJob(phase string, fn func() error) bool {
	s.mu.Lock()
	if s.job.Running {
		s.mu.Unlock()
		return false
	}
	s.job = JobState{Running: true, Phase: phase, Percent: 5, Message: phase + "...", UpdatedAt: time.Now().UTC().Format(time.RFC3339)}
	s.mu.Unlock()

	go func() {
		err := fn()
		if err != nil {
			s.setJob(JobState{Running: false, Phase: phase, Percent: 100, Error: err.Error()})
			return
		}
		s.setJob(JobState{Running: false, Phase: phase, Percent: 100, Message: phase + " completed"})
	}()
	return true
}

// Start binds 127.0.0.1:port (0 for ephemeral) and serves the GUI & API in background.
func (s *Server) Start(port int) (string, *http.Server, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return "", nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := webFS.ReadFile("web/index.html")
		html := strings.ReplaceAll(string(raw), "__TURBO_TOKEN__", s.token)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write([]byte(html))
	})
	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		writeJSON(w, 200, s.buildState())
	})
	mux.HandleFunc("/api/job", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		writeJSON(w, 200, s.getJob())
	})
	mux.HandleFunc("/api/releases", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		t := r.URL.Query().Get("target")
		rels, err := installer.FetchReleases(r.Context(), t)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, rels)
	})
	mux.HandleFunc("/api/patch", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Target  string   `json:"target"`
			Dir     string   `json:"dir"`
			Patches []string `json:"patches"`
			Force   bool     `json:"force"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		ok := s.startJob("Applying patches to "+req.Target, func() error {
			if req.Target == "ide" {
				dir := paths.DetectIDE(req.Dir).Dir
				_, err := patcher.PatchIDE(dir, req.Patches, req.Force)
				return err
			}
			dir := paths.DetectApp(req.Dir).Dir
			_, err := patcher.PatchApp(dir, req.Patches, req.Force)
			return err
		})
		writeJSON(w, 200, map[string]any{"ok": ok})
	})
	mux.HandleFunc("/api/unpatch", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Target string `json:"target"`
			Dir    string `json:"dir"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		ok := s.startJob("Restoring "+req.Target, func() error {
			if req.Target == "ide" {
				return patcher.UnpatchIDE(paths.DetectIDE(req.Dir).Dir)
			}
			return patcher.UnpatchApp(paths.DetectApp(req.Dir).Dir)
		})
		writeJSON(w, 200, map[string]any{"ok": ok})
	})
	mux.HandleFunc("/api/install", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Target    string `json:"target"`
			Dir       string `json:"dir"`
			Version   string `json:"version"`
			URL       string `json:"url"`
			Force     bool   `json:"force"`
			SkipPatch bool   `json:"skipPatch"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		if rawU := strings.TrimSpace(req.URL); rawU != "" {
			if err := validateOfficialInstallURL(r.Context(), rawU); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
		}
		if rawV := strings.TrimSpace(req.Version); rawV != "" {
			if !reValidInstallVersion.MatchString(rawV) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid install version"})
				return
			}
		}
		ok := s.startJob("Installing "+req.Target, func() error {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
			defer cancel()
			info := paths.DetectApp(req.Dir)
			if req.Target == "ide" {
				info = paths.DetectIDE(req.Dir)
			}
			targetVer := req.URL
			if targetVer == "" {
				targetVer = req.Version
			}
			rel, err := installer.ResolveTarget(ctx, req.Target, targetVer, info.Version)
			if err != nil {
				return err
			}
			cb := func(phase string, pct int, msg string) {
				s.setJob(JobState{Running: true, Phase: phase, Percent: pct, Message: msg})
			}
			arch, err := installer.Download(ctx, rel, req.Force, cb)
			if err != nil {
				return err
			}
			if err := installer.InstallPackage(ctx, req.Target, arch, info.Dir, cb); err != nil {
				return err
			}
			if !req.SkipPatch {
				cb("patch", 90, "Applying Turbo patches...")
				if req.Target == "ide" {
					if _, err := patcher.PatchIDE(info.Dir, nil, true); err != nil {
						return err
					}
				} else {
					if _, err := patcher.PatchApp(info.Dir, nil, true); err != nil {
						return err
					}
				}
			}
			if _, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: s.appOv, IDEDir: s.ideOv}); err != nil {
				return err
			}
			return nil
		})
		writeJSON(w, 200, map[string]any{"ok": ok})
	})
	mux.HandleFunc("/api/checksums", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Dir string `json:"dir"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		u, tot, err := checksums.Sync(paths.DetectIDE(req.Dir).Dir, false)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"updated": u, "total": tot})
	})
	mux.HandleFunc("/api/browse-dir", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Initial string `json:"initial"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		p, err := zenity.SelectFile(zenity.Title("Select Antigravity Directory"), zenity.Directory(), zenity.Filename(req.Initial))
		if err != nil {
			writeJSON(w, 200, map[string]any{"canceled": true})
			return
		}
		writeJSON(w, 200, map[string]any{"path": p})
	})
	mux.HandleFunc("/api/proxy", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req map[string]any
		if !decodeJSONBody(w, r, &req) {
			return
		}
		cfg := readProxyCfg()
		oldURL, _ := cfg["url"].(string)
		oldPass, _ := cfg["password"].(string)
		for k, v := range req {
			if k == "url" {
				if inURL, ok := v.(string); ok {
					cfg["url"] = preserveMaskedProxyPassword(oldURL, inURL)
					continue
				}
			}
			if k == "password" {
				if inPass, ok := v.(string); ok {
					cfg["password"] = redact.PreserveMasked(inPass, oldPass)
					continue
				}
			}
			if k == "mode" {
				if m, ok := v.(string); ok {
					lm := strings.ToLower(strings.TrimSpace(m))
					switch lm {
					case "auto", "direct", "tun", "manual", "http", "socks5":
						cfg["mode"] = lm
					default:
						writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid proxy mode"})
						return
					}
					continue
				}
			}
			cfg[k] = v
		}
		if err := writeConfigJSONFile(paths.ProxyConfigPath(), cfg); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		_ = writeConfigJSONFile(paths.LegacyProxyConfigPath(), cfg)
		syncRouterPost("/api/turbo/proxy", map[string]any{"mode": cfg["mode"], "url": cfg["url"]})
		writeJSON(w, 200, sanitizeProxyCfgForClient(cfg))
	})
	mux.HandleFunc("/api/shortcut", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req shortcut.Options
		if !decodeJSONBody(w, r, &req) {
			return
		}
		for _, field := range []string{req.TurboExe, req.AppDir, req.IDEDir} {
			if strings.ContainsAny(field, "\r\n\x00") {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid control character in shortcut path"})
				return
			}
		}
		if exe := strings.TrimSpace(req.TurboExe); exe != "" {
			st, statErr := os.Stat(exe)
			if statErr != nil || st.IsDir() || (runtime.GOOS != "windows" && st.Mode()&0o111 == 0) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("invalid turbo executable path %q", exe)})
				return
			}
		}
		list, err := shortcut.Apply(req)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "paths": list})
	})
	mux.HandleFunc("/api/self-update", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		if r.Method == http.MethodPost {
			ok := s.startJob("Updating Antigravity Turbo", func() error {
				_, err := updater.ApplySelf(context.Background())
				return err
			})
			writeJSON(w, 200, map[string]any{"ok": ok})
			return
		}
		writeJSON(w, 200, updater.CheckSelf(r.Context()))
	})
	mux.HandleFunc("/api/launch", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req struct {
			Target string `json:"target"`
			Dir    string `json:"dir"`
		}
		if !decodeJSONBody(w, r, &req) {
			return
		}
		var exe string
		if req.Target == "ide" {
			exe = paths.DetectIDE(req.Dir).Executable
		} else {
			exe = paths.DetectApp(req.Dir).Executable
		}
		if exe == "" {
			writeJSON(w, 404, map[string]string{"error": "executable not found"})
			return
		}
		if err := launchInstanceDetached(InstanceItem{Name: req.Target, Executable: exe, IsPrimary: true}); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "executable": exe})
	})
	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		var lines []string
		for _, p := range []string{filepath.Join(paths.ConfigDir(), "router.log"), filepath.Join(paths.ConfigDir(), "ui_debug.log")} {
			if raw := readTailLines(p, 80, 64*1024); raw != "" {
				lines = append(lines, "=== "+filepath.Base(p)+" ===", sanitizeSensitiveText(raw))
			}
		}
		writeJSON(w, 200, map[string]string{"text": strings.Join(lines, "\n\n")})
	})

	srv := &http.Server{Handler: localOriginGuard(mux), ReadHeaderTimeout: 15 * time.Second}
	addr := "http://" + ln.Addr().String()
	go func() { _ = srv.Serve(ln) }()
	return addr, srv, nil
}
