package gui

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/bench"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/history"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func detectInstallSummaryGo(appOv, ideOv string) string {
	app := paths.DetectApp(appOv)
	ide := paths.DetectIDE(ideOv)
	appStr := "not installed"
	if app.Installed {
		appStr = fmt.Sprintf("v%s (%s)", fallbackDash(app.Version), app.Dir)
	}
	ideStr := "not installed"
	if ide.Installed {
		ideStr = fmt.Sprintf("v%s (%s)", fallbackDash(ide.Version), ide.Dir)
	}
	return fmt.Sprintf("App: %s | IDE: %s", appStr, ideStr)
}

func pullSuiteRepo(ctx context.Context) (string, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return "Repository update skipped in test mode", nil
	}
	repoDir := updater.FindSuiteRepoDir()
	if repoDir == "" {
		return "", fmt.Errorf("suite git repository not found")
	}
	if st, err := os.Stat(filepath.Join(repoDir, ".git")); err != nil || !st.IsDir() {
		return "", fmt.Errorf("not a git repository: %s", repoDir)
	}
	cmd := exec.CommandContext(ctx, "git", "-C", repoDir, "-c", "core.fileMode=false", "pull", "--ff-only", "origin", "main")
	hideCommandWindow(cmd)
	out, err := cmd.CombinedOutput()
	txt := strings.TrimSpace(string(out))
	if err != nil {
		if txt != "" {
			return "", fmt.Errorf("git pull failed: %s", txt)
		}
		return "", fmt.Errorf("git pull failed: %w", err)
	}
	if txt == "" {
		return "Suite repository is up to date", nil
	}
	return txt, nil
}

func migrateLegacyChats(ctx context.Context) (string, error) {
	home := paths.HomeDir()
	masterDir := filepath.Join(home, ".gemini", "antigravity")
	var sources []string
	addIfDir := func(p string) {
		fi, err := os.Lstat(p)
		if err == nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
			sources = append(sources, p)
		}
	}
	addIfDir(filepath.Join(home, ".gemini", "antigravity-ide"))
	addIfDir(filepath.Join(home, ".antigravity-profile2", ".gemini", "antigravity"))
	if ents, err := os.ReadDir(home); err == nil {
		for _, ent := range ents {
			if !ent.IsDir() {
				continue
			}
			n := ent.Name()
			if strings.HasPrefix(n, ".antigravity-profile-") || strings.HasPrefix(n, ".antigravity-clone-") {
				addIfDir(filepath.Join(home, n, ".gemini", "antigravity"))
				addIfDir(filepath.Join(home, n, ".gemini", "antigravity-ide"))
			}
		}
	}
	mergedTotal, skippedTotal := 0, 0
	for _, src := range sources {
		stats, err := history.Merge(ctx, masterDir, src, false)
		if err != nil {
			return "", err
		}
		mergedTotal += stats.MergedCount
		skippedTotal += stats.SkippedCount
	}
	if len(sources) == 0 {
		items, _ := history.ListConversations(masterDir)
		return fmt.Sprintf("No separate legacy chat stores found (master has %d conversation(s))", len(items)), nil
	}
	return fmt.Sprintf("Migrated %d conversation(s) across %d store(s), skipped %d up-to-date", mergedTotal, len(sources), skippedTotal), nil
}

func runFullBenchmarkGo(proxyURL string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	metrics := bench.RunNetworkBenchmark(ctx, nil)
	var lines []string
	lines = append(lines, "=== DNS / DoH / TCP / TLS Diagnostics ===")
	for _, m := range metrics {
		tlsMs := "-"
		if m.TLSHandshakeMs != nil {
			tlsMs = fmt.Sprintf("%.1fms", *m.TLSHandshakeMs)
		}
		lines = append(lines, fmt.Sprintf("  %s | resolved=%s real=%s | fakeIP=%v | v6Blackhole=%v | tls=%s alpn=%s err=%s",
			m.Host, fallbackDash(m.ResolvedIP), fallbackDash(m.RealIP), m.FakeIPDetected, m.IPv6Blackhole, tlsMs, fallbackDash(m.NegotiatedALPN), fallbackDash(m.TLSError)))
	}
	httpOut, err := runGoNetworkBenchmark(proxyURL)
	if err != nil {
		return strings.Join(lines, "\n"), err
	}
	return strings.Join(lines, "\n") + "\n\n" + httpOut, nil
}

func readUsageReportGo() string {
	raw := readUsageSummaryLocal()
	if !strings.HasPrefix(raw, "No local usage stats") {
		return raw
	}
	st := usage.NewStore()
	dash := st.Dashboard("7d", "all", "", "")
	if b, err := json.MarshalIndent(dash, "", "  "); err == nil && len(b) > 0 {
		return string(b)
	}
	return raw
}

func restartServicesGo(appOv, ideOv string) (string, error) {
	if runtime.GOOS == "windows" {
		return "No Linux systemd services to restart on Windows", nil
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return "Service refresh skipped in test mode", nil
	}
	created, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: appOv, IDEDir: ideOv})
	if err != nil {
		return "", err
	}
	if scBin, lookErr := exec.LookPath("systemctl"); lookErr == nil && scBin != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_ = exec.CommandContext(ctx, scBin, "--user", "try-restart", "antigravity-turbo.service", "antigravity-turbo-daemon.service").Run()
		cancel()
	}
	return fmt.Sprintf("Refreshed %d shortcut(s) and checked user services", len(created)), nil
}
