package gui

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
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

// NewServer constructs a Turbo GUI control server.
func NewServer(appDirOverride, ideDirOverride string) *Server {
	b := make([]byte, 24)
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

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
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
	App         any               `json:"app"`
	IDE         any               `json:"ide"`
	Net         netprobe.Report   `json:"net"`
	ProxyConfig map[string]any    `json:"proxyConfig"`
	Accounts    []sanitizedAcct   `json:"accounts"`
	Job         JobState          `json:"job"`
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
	p := filepath.Join(paths.ConfigDir(), "proxy.json")
	cfg := map[string]any{"mode": "auto", "url": ""}
	if raw, err := os.ReadFile(p); err == nil {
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

// Start binds 127.0.0.1:port (0 for ephemeral) and serves the GUI & API in background.
func (s *Server) Start(port int) (string, *http.Server, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return "", nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := webFS.ReadFile("web/index.html")
		html := strings.ReplaceAll(string(raw), "__TURBO_TOKEN__", s.token)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
					_, _ = patcher.PatchIDE(info.Dir, nil, true)
				} else {
					_, _ = patcher.PatchApp(info.Dir, nil, true)
				}
			}
			_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: s.appOv, IDEDir: s.ideOv})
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		_ = json.NewDecoder(r.Body).Decode(&req)
		cfg := readProxyCfg()
		for k, v := range req {
			cfg[k] = v
		}
		p := filepath.Join(paths.ConfigDir(), "proxy.json")
		_ = os.MkdirAll(filepath.Dir(p), 0o700)
		if out, err := json.MarshalIndent(cfg, "", "  "); err == nil {
			_ = os.WriteFile(p, append(out, '\n'), 0o600)
		}
		writeJSON(w, 200, cfg)
	})
	mux.HandleFunc("/api/shortcut", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) || r.Method != http.MethodPost {
			return
		}
		var req shortcut.Options
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		_ = json.NewDecoder(r.Body).Decode(&req)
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
		cmd := exec.Command(exe)
		_ = cmd.Start()
		writeJSON(w, 200, map[string]any{"ok": true, "executable": exe})
	})
	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		if !s.checkAuth(w, r) {
			return
		}
		var lines []string
		for _, p := range []string{filepath.Join(paths.ConfigDir(), "router.log"), filepath.Join(paths.ConfigDir(), "ui_debug.log")} {
			if raw, err := os.ReadFile(p); err == nil {
				parts := strings.Split(strings.TrimSpace(string(raw)), "\n")
				if len(parts) > 80 {
					parts = parts[len(parts)-80:]
				}
				lines = append(lines, "=== "+filepath.Base(p)+" ===", strings.Join(parts, "\n"))
			}
		}
		writeJSON(w, 200, map[string]string{"text": strings.Join(lines, "\n\n")})
	})

	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 15 * time.Second}
	addr := "http://" + ln.Addr().String()
	go func() { _ = srv.Serve(ln) }()
	return addr, srv, nil
}
