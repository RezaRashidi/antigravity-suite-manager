package gui

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func writeConfigJSONFile(dst string, data any) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.%d.tmp", dst, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func readExperimentsFlagsFile() map[string]bool {
	out := map[string]bool{}
	p := filepath.Join(paths.ConfigDir(), "experiments.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return out
	}
	var doc struct {
		Flags map[string]bool `json:"flags"`
	}
	if json.Unmarshal(raw, &doc) == nil && doc.Flags != nil {
		return doc.Flags
	}
	return out
}

func writeExperimentsFlagsFile(flags map[string]bool) error {
	p := filepath.Join(paths.ConfigDir(), "experiments.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	doc["flags"] = flags
	return writeConfigJSONFile(p, doc)
}

func runGoNetworkBenchmark(proxyURL string) (string, error) {
	targets := []string{
		"https://daily-cloudcode-pa.googleapis.com",
		"https://aicode.googleapis.com",
		"https://oauth2.googleapis.com",
		"https://api.github.com",
	}
	probe := func(label string, tr *http.Transport) []string {
		cl := &http.Client{Timeout: 6 * time.Second}
		if tr != nil {
			cl.Transport = tr
		}
		var out []string
		for _, u := range targets {
			start := time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			req, reqErr := http.NewRequestWithContext(ctx, http.MethodHead, u, nil)
			if reqErr != nil {
				cancel()
				out = append(out, fmt.Sprintf("  [%s] %s -> ERR (%v)", label, u, reqErr))
				continue
			}
			resp, err := cl.Do(req)
			cancel()
			ms := time.Since(start).Milliseconds()
			if err != nil {
				out = append(out, fmt.Sprintf("  [%s] %s -> ERR (%v) in %dms", label, u, err, ms))
				continue
			}
			_ = resp.Body.Close()
			out = append(out, fmt.Sprintf("  [%s] %s -> HTTP %d in %dms", label, u, resp.StatusCode, ms))
		}
		return out
	}

	var lines []string
	lines = append(lines, "=== Direct Connection Latency ===")
	lines = append(lines, probe("Direct", &http.Transport{Proxy: nil})...)
	if strings.TrimSpace(proxyURL) != "" {
		if pu, err := url.Parse(strings.TrimSpace(proxyURL)); err == nil {
			lines = append(lines, "")
			lines = append(lines, "=== Configured Proxy ("+netprobe.RedactProxyURL(proxyURL)+") ===")
			lines = append(lines, probe("Proxy", &http.Transport{Proxy: http.ProxyURL(pu)})...)
		}
	}
	rep := netprobe.Discover()
	if rep.TunActive {
		lines = append(lines, fmt.Sprintf("\nActive TUN interfaces: %v", rep.TunNames))
	}
	if len(rep.Candidates) > 0 {
		lines = append(lines, "\n=== Local Proxy Candidates Port Ping ===")
		for _, c := range rep.Candidates {
			hostPort := net.JoinHostPort("127.0.0.1", strconv.Itoa(c.Port))
			if c.Port <= 0 {
				lines = append(lines, fmt.Sprintf("  %s (%s)", c.URL, c.Source))
				continue
			}
			start := time.Now()
			conn, err := net.DialTimeout("tcp", hostPort, 800*time.Millisecond)
			ms := time.Since(start).Milliseconds()
			if err != nil {
				lines = append(lines, fmt.Sprintf("  %s -> unreachable (%v)", c.URL, err))
			} else {
				_ = conn.Close()
				lines = append(lines, fmt.Sprintf("  %s (%s) -> TCP OK in %dms", c.URL, c.Source, ms))
			}
		}
	}
	return strings.Join(lines, "\n"), nil
}

func readUsageSummaryLocal() string {
	p := filepath.Join(paths.ConfigDir(), "usage_stats.json")
	if raw, err := os.ReadFile(p); err == nil && len(raw) > 0 {
		return string(raw)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, accounts.RouterBaseURL()+"/api/usage/dashboard?range=7d&account=all", nil)
	if err == nil {
		resp, doErr := (&http.Client{Timeout: 3 * time.Second}).Do(req)
		if doErr == nil {
			defer resp.Body.Close()
			if raw, rErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20)); rErr == nil && len(raw) > 0 {
				return string(raw)
			}
		}
	}
	return "No local usage stats recorded yet (start Antigravity router to accumulate live token metrics)."
}

func readProxyConfigFile() ProxyConfig {
	cfg := ProxyConfig{Mode: "auto"}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.Mode == "" {
		cfg.Mode = "auto"
	}
	return cfg
}

func writeProxyConfigFile(mode, rawURL string) error {
	p := paths.ProxyConfigPath()
	cur := map[string]any{}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cur)
	}
	cur["mode"] = strings.ToLower(strings.TrimSpace(mode))
	if rawURL != "" || mode == "direct" || mode == "auto" || mode == "tun" {
		cur["url"] = strings.TrimSpace(rawURL)
	}
	if err := writeConfigJSONFile(p, cur); err != nil {
		return err
	}
	_ = writeConfigJSONFile(paths.LegacyProxyConfigPath(), cur)
	syncRouterPost("/api/turbo/proxy", map[string]any{"mode": cur["mode"], "url": cur["url"]})
	return nil
}

func syncRouterPost(pathSuffix string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1800*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, accounts.RouterBaseURL()+pathSuffix, bytes.NewReader(raw))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	cl := &http.Client{Timeout: 1800 * time.Millisecond}
	resp, err := cl.Do(req)
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}

func readFailoverPolicyFile() string {
	p := filepath.Join(accounts.AccountsDir(), "router_policy.json")
	if raw, err := os.ReadFile(p); err == nil {
		var doc struct {
			FailoverPolicy string `json:"failoverPolicy"`
		}
		if json.Unmarshal(raw, &doc) == nil && doc.FailoverPolicy == "manual" {
			return "manual"
		}
	}
	return "smart"
}

func writeFailoverPolicyFile(policy string) error {
	val := "smart"
	if strings.ToLower(strings.TrimSpace(policy)) == "manual" {
		val = "manual"
	}
	pol := accounts.ReadRouterPolicy()
	pol.FailoverPolicy = val
	if err := accounts.WriteRouterPolicy(pol); err != nil {
		return err
	}
	syncRouterPost("/api/turbo/failover-policy", map[string]string{"policy": val})
	return nil
}

func readRtlConfigFile() RtlConfig {
	cfg := RtlConfig{IsRTL: true, LH: "1.6", FS: "16"}
	p := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.LH == "" {
		cfg.LH = "1.6"
	}
	if cfg.FS == "" {
		cfg.FS = "16"
	}
	return cfg
}

func writeRtlConfigFile(cfg RtlConfig) error {
	p := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	cur := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cur)
	}
	cur["isRTL"] = cfg.IsRTL
	cur["forceRTL"] = cfg.ForceRTL
	cur["faFont"] = strings.TrimSpace(cfg.FaFont)
	cur["enFont"] = strings.TrimSpace(cfg.EnFont)
	cur["codeFont"] = strings.TrimSpace(cfg.CodeFont)
	cur["lh"] = cfg.LH
	cur["fs"] = cfg.FS
	cur["fw"] = cfg.FW
	return writeConfigJSONFile(p, cur)
}

func readErrorRecords(filter string, limit int) []ErrorRecord {
	logDir := filepath.Join(paths.ConfigDir(), "logs")
	entries, err := os.ReadDir(logDir)
	if err != nil {
		return nil
	}
	q := strings.ToLower(strings.TrimSpace(filter))
	var out []ErrorRecord
	for _, e := range entries {
		if e.IsDir() || (!strings.HasPrefix(e.Name(), "errors") || !strings.HasSuffix(e.Name(), ".jsonl")) {
			continue
		}
		rawText := readTailLines(filepath.Join(logDir, e.Name()), 0, 512*1024)
		if rawText == "" {
			continue
		}
		for _, line := range strings.Split(rawText, "\n") {
			t := strings.TrimSpace(line)
			if t == "" {
				continue
			}
			var rec ErrorRecord
			if json.Unmarshal([]byte(t), &rec) != nil {
				continue
			}
			if q != "" {
				hay := strings.ToLower(strings.Join([]string{
					rec.ErrorID, rec.Model, rec.Account, rec.RequestedAccount, rec.ActualAccount, rec.Error, rec.Reason, rec.CascadeID,
				}, " "))
				if !strings.Contains(hay, q) {
					continue
				}
			}
			out = append(out, rec)
		}
	}
	slices.SortFunc(out, func(a, b ErrorRecord) int {
		return strings.Compare(b.TS, a.TS)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func readTurboLogsTail(filter string) string {
	q := strings.ToLower(strings.TrimSpace(filter))
	var parts []string
	for _, name := range []string{"traffic.log", "router.log", "ui_debug.log"} {
		fp := filepath.Join(paths.ConfigDir(), name)
		rawText := readTailLines(fp, 0, 128*1024)
		if rawText == "" {
			continue
		}
		lines := strings.Split(strings.TrimSpace(rawText), "\n")
		var kept []string
		for _, ln := range lines {
			if q == "" || strings.Contains(strings.ToLower(ln), q) {
				kept = append(kept, ln)
			}
		}
		if len(kept) > 40 {
			kept = kept[len(kept)-40:]
		}
		if len(kept) > 0 {
			parts = append(parts, "=== "+name+" ===\n"+sanitizeSensitiveText(strings.Join(kept, "\n")))
		}
	}
	return strings.Join(parts, "\n\n")
}

// QueryErrorRecords filters persistent Error IDs from logs/errors.jsonl.
func QueryErrorRecords(filter string, limit int) []ErrorRecord {
	if limit <= 0 {
		limit = 30
	}
	return readErrorRecords(filter, limit)
}

func findManageScript() string {
	cands := []string{
		filepath.Join(os.Getenv("ANTIGRAVITY_SUITE_DIR"), "bin", "manage-antigravity.sh"),
		filepath.Join(paths.HomeDir(), ".antigravity-suite-manager", "bin", "manage-antigravity.sh"),
	}
	for _, c := range cands {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	return ""
}

func runManageScript(args ...string) (string, error) {
	if runtime.GOOS == "windows" {
		return "", fmt.Errorf("this Linux-only suite shell command is disabled on Windows")
	}
	scr := findManageScript()
	if scr == "" {
		return "", fmt.Errorf("manage-antigravity.sh not found")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "bash", append([]string{scr, "--no-auto-update"}, args...)...)
	cmd.Env = append(os.Environ(), "REAL_HOME="+paths.HomeDir(), "TERM=dumb", "NO_COLOR=1")
	out, err := cmd.CombinedOutput()
	txt := strings.TrimSpace(string(out))
	if err != nil {
		if txt != "" {
			return txt, fmt.Errorf("%s", txt)
		}
		return "", err
	}
	return txt, nil
}

func openExternalURL(rawURL string) error {
	clean := strings.TrimSpace(rawURL)
	u, err := url.Parse(clean)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return fmt.Errorf("invalid external URL: %q", rawURL)
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return nil
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", clean)
	case "darwin":
		cmd = exec.Command("open", clean)
	default:
		cmd = exec.Command("xdg-open", clean)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
