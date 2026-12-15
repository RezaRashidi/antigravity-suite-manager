package paths

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
)

func TestPathsDetectionAndVersionReading(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, ".cache", "antigravity-suite"))

	if got := HomeDir(); got != tmp {
		t.Fatalf("HomeDir = %q, want %q", got, tmp)
	}
	if got := ConfigDir(); got != filepath.Join(tmp, ".config", "antigravity") {
		t.Fatalf("ConfigDir mismatch: %q", got)
	}
	if got := CacheDir(); got != filepath.Join(tmp, ".cache", "antigravity-suite") {
		t.Fatalf("CacheDir mismatch: %q", got)
	}

	// Legacy proxy fallback -> primary proxy.json override
	_ = os.MkdirAll(ConfigDir(), 0o755)
	_ = os.WriteFile(LegacyProxyConfigPath(), []byte(`{"mode":"socks5"}`), 0o600)
	if raw, err := ReadProxyConfigBytes(); err != nil || string(raw) != `{"mode":"socks5"}` {
		t.Fatalf("expected legacy proxy fallback, got %q (%v)", raw, err)
	}
	_ = os.WriteFile(ProxyConfigPath(), []byte(`{"mode":"direct"}`), 0o600)
	if raw, err := ReadProxyConfigBytes(); err != nil || string(raw) != `{"mode":"direct"}` {
		t.Fatalf("expected primary proxy.json priority, got %q (%v)", raw, err)
	}

	// App ASAR detection & version read
	appDir := filepath.Join(tmp, "opt", "Antigravity-x64")
	srcDir := filepath.Join(tmp, "app-src")
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.MkdirAll(srcDir, 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"version":"2.40.0"}`), 0o644)
	if err := asarutil.Pack(filepath.Join(appDir, "resources", "app.asar"), srcDir, nil); err != nil {
		t.Fatal(err)
	}
	appInfo := DetectApp(appDir)
	if !appInfo.Installed || appInfo.Version != "2.40.0" {
		t.Fatalf("unexpected DetectApp: %+v", appInfo)
	}

	// IDE product.json & package.json version read
	ideDir := filepath.Join(tmp, "opt", "antigravity-ide")
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "main.js"), []byte("// mock main"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.1"}`), 0o644)
	ideInfo := DetectIDE(ideDir)
	if !ideInfo.Installed || ideInfo.Version != "2.10.1" {
		t.Fatalf("unexpected DetectIDE: %+v", ideInfo)
	}

	if err := SaveInstallOverrides(appDir, ideDir); err != nil {
		t.Fatalf("SaveInstallOverrides failed: %v", err)
	}
	gotApp, gotIDE := ReadInstallOverrides()
	if gotApp != appDir || gotIDE != ideDir {
		t.Fatalf("ReadInstallOverrides = (%q, %q), want (%q, %q)", gotApp, gotIDE, appDir, ideDir)
	}
	if err := SaveInstallOverrides(appDir+"$evil", ideDir); err == nil {
		t.Fatalf("expected error on unsafe override chars")
	}

	// macOS Contents/Resources/app/out/main.js layout
	macIDE := filepath.Join(tmp, "Antigravity IDE.app")
	_ = os.MkdirAll(filepath.Join(macIDE, "Contents", "Resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(macIDE, "Contents", "Resources", "app", "out", "main.js"), []byte("// mac main"), 0o644)
	_ = os.WriteFile(filepath.Join(macIDE, "Contents", "Resources", "app", "product.json"), []byte(`{"ideVersion":"2.11.0"}`), 0o644)
	macInfo := DetectIDE(macIDE)
	if !macInfo.Installed || macInfo.Version != "2.11.0" {
		t.Fatalf("expected macOS IDE detection, got %+v", macInfo)
	}
}

func TestValidateAndOpenExternalURLCommands(t *testing.T) {
	if got, err := ValidateExternalHTTPURL(" https://github.com/RezaRashidi/antigravity-suite-manager "); err != nil || got != "https://github.com/RezaRashidi/antigravity-suite-manager" {
		t.Fatalf("expected trimmed valid URL, got (%q, %v)", got, err)
	}
	for _, bad := range []string{"", "javascript:alert(1)", "file:///etc/passwd", "https://user:pass@example.com", "https://example.com/\nfoo", "not a url"} {
		if _, err := ValidateExternalHTTPURL(bad); err == nil || !strings.Contains(err.Error(), "invalid external URL") {
			t.Fatalf("expected %q to fail with invalid external URL, got %v", bad, err)
		}
	}

	linBin, linArgs := browserOpenCommandArgs("linux", "https://github.com/RezaRashidi/antigravity-suite-manager")
	if linBin != "xdg-open" || len(linArgs) != 1 || linArgs[0] != "https://github.com/RezaRashidi/antigravity-suite-manager" {
		t.Fatalf("xdg-open must NOT receive '--' (causes exit 1 unexpected option), got %s %v", linBin, linArgs)
	}
	macBin, macArgs := browserOpenCommandArgs("darwin", "https://example.com")
	if macBin != "open" || len(macArgs) != 1 || macArgs[0] != "https://example.com" {
		t.Fatalf("unexpected darwin args: %s %v", macBin, macArgs)
	}
	winBin, winArgs := browserOpenCommandArgs("windows", "https://example.com")
	if winBin != "rundll32" || len(winArgs) != 2 || winArgs[0] != "url.dll,FileProtocolHandler" {
		t.Fatalf("unexpected windows args: %s %v", winBin, winArgs)
	}

	t.Setenv("ANTIGRAVITY_TEST", "1")
	if err := OpenExternalURL("https://github.com/RezaRashidi/antigravity-suite-manager"); err != nil {
		t.Fatalf("expected OpenExternalURL to pass in test mode: %v", err)
	}
}

func TestDiscoverLSRuntimeAndCandidateLSBinaries(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	_ = os.MkdirAll(cfgDir, 0o700)

	daemonDir := filepath.Join(tmp, ".gemini", "antigravity", "daemon")
	_ = os.MkdirAll(daemonDir, 0o700)

	// Dead PID hub file must be skipped in favor of live PID ls_ file.
	_ = os.WriteFile(filepath.Join(daemonDir, "hub_dead.json"), []byte(`{"httpPort":41111,"csrfToken":"dead-tok","pid":999999999}`), 0o600)
	// Live PID (current test process) daemon file with httpPort only.
	pidStr := strconv.Itoa(os.Getpid())
	_ = os.WriteFile(filepath.Join(daemonDir, "ls_live.json"), []byte(`{"httpPort":42222,"csrfToken":"live-tok","pid":`+pidStr+`,"lsVersion":"2.40.0"}`), 0o600)

	ep, ok := DiscoverLSRuntime()
	if !ok || ep.Port != 42222 || ep.HTTPPort != 42222 || ep.HTTPSPort != 0 || ep.CSRFToken != "live-tok" || ep.Version != "2.40.0" || ep.Source != "ls_live.json" {
		t.Fatalf("unexpected DiscoverLSRuntime from daemon dir: ok=%v ep=%+v", ok, ep)
	}

	// Remove live daemon file -> falls back to ConfigDir()/ls_runtime.json.
	_ = os.Remove(filepath.Join(daemonDir, "ls_live.json"))
	_ = os.WriteFile(filepath.Join(cfgDir, "ls_runtime.json"), []byte(`{"port":43333,"httpsPort":43333,"csrf":"rt-tok"}`), 0o600)
	ep2, ok2 := DiscoverLSRuntime()
	if !ok2 || ep2.Port != 43333 || ep2.HTTPSPort != 43333 || ep2.CSRFToken != "rt-tok" || ep2.Source != "ls_runtime.json" {
		t.Fatalf("unexpected DiscoverLSRuntime fallback: ok=%v ep=%+v", ok2, ep2)
	}

	// CandidateLSBinaries includes ANTIGRAVITY_LS_BINARY + App/IDE install binaries.
	customBin := filepath.Join(tmp, "custom_ls")
	_ = os.WriteFile(customBin, []byte("mock-ls"), 0o600)
	t.Setenv("ANTIGRAVITY_LS_BINARY", customBin)

	appDir := filepath.Join(tmp, "app-install")
	appLS := filepath.Join(appDir, "resources", "bin", "language_server")
	_ = os.MkdirAll(filepath.Dir(appLS), 0o755)
	_ = os.WriteFile(appLS, []byte("mock-app-ls"), 0o600)
	srcDir := filepath.Join(tmp, "src-asar")
	_ = os.MkdirAll(srcDir, 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"version":"2.40.0"}`), 0o644)
	_ = asarutil.Pack(filepath.Join(appDir, "resources", "app.asar"), srcDir, nil)

	ideDir := filepath.Join(tmp, "ide-install")
	ideLS := filepath.Join(ideDir, "resources", "app", "extensions", "antigravity", "bin", "language_server_linux_x64")
	_ = os.MkdirAll(filepath.Dir(ideLS), 0o755)
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "main.js"), []byte("// main"), 0o644)
	_ = os.WriteFile(ideLS, []byte("mock-ide-ls"), 0o600)

	if err := SaveInstallOverrides(appDir, ideDir); err != nil {
		t.Fatal(err)
	}
	cands := CandidateLSBinaries()
	hasCustom, hasApp, hasIDE := false, false, false
	for _, c := range cands {
		switch c {
		case customBin:
			hasCustom = true
		case appLS:
			hasApp = true
		case ideLS:
			hasIDE = true
		}
	}
	if !hasCustom || !hasApp || !hasIDE {
		t.Fatalf("expected custom, app, and ide LS binaries in %v", cands)
	}
}

func TestResolveTurboExecutableNeverReturnsTestBinary(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_TURBO_BIN", "")
	got := ResolveTurboExecutablePath()
	low := strings.ToLower(filepath.Base(got))
	if strings.HasSuffix(low, ".test") || strings.HasSuffix(low, ".test.exe") {
		t.Fatalf("ResolveTurboExecutablePath must NEVER return a go test binary (%q)", got)
	}
	for _, sample := range []string{"/tmp/gateway.test", `C:\temp\gateway.test.exe`, "C:/temp/turbo.test.exe"} {
		if !isGoTestBinary(sample) {
			t.Fatalf("expected isGoTestBinary(%q) = true", sample)
		}
	}
}
