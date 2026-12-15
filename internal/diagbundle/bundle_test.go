package diagbundle

import (
	"archive/zip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
)

func TestCreateBundleRedactsSecretsAndExcludesCredentials(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "Antigravity")
	logDir := filepath.Join(cfgDir, "logs")
	acctDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(logDir, 0o755)
	_ = os.MkdirAll(acctDir, 0o755)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", logDir)

	// Plant realistic secret fixtures across logs and accounts/ that must NEVER leak into zip.
	_ = os.WriteFile(filepath.Join(acctDir, "real.person@sample.invalid.json"), []byte(`{"token":{"access_token":"ya29.super-secret-leak"}}`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, "oauth_credentials.json"), []byte(`{"client_secret":"GOCSPX-secret-file-leak"}`), 0o600)
	dLog := filepath.Join(logDir, "daemon.log")
	_ = os.WriteFile(dLog, []byte("2026-12-15 INFO acct=real.person@sample.invalid Authorization: Bearer ya29.daemon-secret-tok\n"), 0o600)
	_ = os.WriteFile(filepath.Join(logDir, "main.log"), []byte("ERROR key=AIzaSySecretAppKey123456 user=real.person@sample.invalid\n"), 0o644)
	ideSessDir := filepath.Join(tmp, ".config", "Antigravity IDE", "logs", "20261215T155114")
	_ = os.MkdirAll(ideSessDir, 0o755)
	_ = os.WriteFile(filepath.Join(ideSessDir, "main.log"), []byte("IDE session log user=real.person@sample.invalid\n"), 0o644)

	_, err := errlog.Log(errlog.Record{
		Category:  "http_error",
		Account:   "real.person@sample.invalid",
		Model:     "claude-opus-4-6-thinking",
		Error:     "upstream fail access_token=sk-leak-987654321",
		Proxy:     "http://user:pwsecret@127.0.0.1:8080",
		CascadeID: "cas-bundle-1",
	}, errlog.Options{Dir: logDir, DisableDedup: true})
	if err != nil {
		t.Fatal(err)
	}

	outZip := filepath.Join(tmp, "out", "diag.zip")
	res, err := Create(Options{
		OutPath:   outZip,
		ConfigDir: cfgDir,
		LogDir:    logDir,
		DaemonLog: dLog,
		Now:       time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC),
		ProxyMode: "auto",
		ProxyURL:  "socks5://u:pass999@127.0.0.1:10808",
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if res.ErrorCount < 1 || res.SizeBytes <= 0 {
		t.Fatalf("unexpected Create result: %+v", res)
	}

	zr, err := zip.OpenReader(outZip)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()

	var seenFiles []string
	for _, zf := range zr.File {
		seenFiles = append(seenFiles, zf.Name)
		if strings.Contains(zf.Name, "accounts/") && !strings.HasPrefix(zf.Name, "accounts-summary") {
			t.Fatalf("raw accounts file must not be in zip: %s", zf.Name)
		}
		if strings.Contains(zf.Name, "oauth_credentials") {
			t.Fatalf("oauth_credentials must not be in zip: %s", zf.Name)
		}
		rc, err := zf.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		txt := string(b)
		for _, secret := range []string{
			"ya29.super-secret-leak",
			"ya29.daemon-secret-tok",
			"GOCSPX-secret-file-leak",
			"AIzaSySecretAppKey123456",
			"sk-leak-987654321",
			"pwsecret",
			"pass999",
			"real.person@sample.invalid",
		} {
			if strings.Contains(txt, secret) {
				t.Fatalf("secret/PII %q leaked into zip entry %s:\n%s", secret, zf.Name, txt)
			}
		}
	}
	joined := strings.Join(seenFiles, ",")
	for _, want := range []string{"manifest.json", "errors.jsonl", "daemon.log", "app/main.log", "ide/main.log", "env.json", "net-probe.json", "accounts-summary.json"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected zip member %q in %v", want, seenFiles)
		}
	}
}
