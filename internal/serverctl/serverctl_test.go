package serverctl

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

func TestServerSetupNginxUnitAndStatus(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	en := true
	user := "opsadmin"
	pw := "StrongServerPass!42"
	dom := "agy.example.org"
	strict := true
	view, ports, _, err := ApplyServerConfig(sharegw.ServerUpdateInput{
		Enabled:          &en,
		Username:         &user,
		Password:         &pw,
		Domain:           &dom,
		StrictDomainOnly: &strict,
	}, 41999)
	if err != nil {
		t.Fatalf("ApplyServerConfig failed: %v", err)
	}
	if !view.Enabled || view.Username != "opsadmin" || view.BindIP != "127.0.0.1" || !view.TrustProxy || !view.StrictDomainOnly || ports.Server != 43001 {
		t.Fatalf("unexpected ServerConfigView: %+v ports=%+v", view, ports)
	}

	st, err := LoadStatus(41999)
	if err != nil {
		t.Fatalf("LoadStatus failed: %v", err)
	}
	if ok, _ := st["ok"].(bool); !ok {
		t.Fatalf("expected ok=true in LoadStatus")
	}

	nginx := RenderNginxConfig("agy.example.org", 43001, "127.0.0.1")
	for _, want := range []string{"server_name agy.example.org;", "proxy_pass http://127.0.0.1:43001;", "X-Forwarded-Proto $scheme;", "X-Forwarded-For $remote_addr;", "gzip on;", "Strict-Transport-Security"} {
		if !strings.Contains(nginx, want) {
			t.Fatalf("nginx config missing %q", want)
		}
	}

	unit := BuildSystemdUnit("/usr/local/bin/antigravity-turbo", 41999, true, "", false)
	for _, want := range []string{"Restart=always", "NoNewPrivileges=true", "UMask=0077", "KillMode=control-group", "LimitNOFILE=65536", "GOMEMLIMIT=256MiB", "server run --port 41999 --with-app=true", "WantedBy=default.target"} {
		if !strings.Contains(unit, want) {
			t.Fatalf("systemd unit missing %q:\n%s", want, unit)
		}
	}

	if _, _, _, err := RevokeSessions("", 41999); err != nil {
		t.Fatalf("RevokeSessions failed: %v", err)
	}

	sysUnit := BuildSystemdUnit("/usr/local/bin/antigravity-turbo", 41999, true, "", true)
	for _, want := range []string{"Environment=HOME=", "WorkingDirectory=", "WantedBy=multi-user.target"} {
		if !strings.Contains(sysUnit, want) {
			t.Fatalf("system unit missing %q:\n%s", want, sysUnit)
		}
	}
}
