// Package serverctl implements headless Server Mode CLI setup, Nginx config rendering,
// systemd service management, and always-on daemon/App supervision.
package serverctl

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

// ServiceUnitName is the canonical systemd unit name for always-on Server Mode.
const ServiceUnitName = "antigravity-server.service"

// ApplyServerConfig updates Server Mode configuration on disk and notifies a running local daemon if online.
func ApplyServerConfig(in sharegw.ServerUpdateInput, routerPort int) (sharegw.ServerConfigView, sharegw.ModePorts, bool, error) {
	srv := sharegw.NewServer(sharegw.DefaultConfig())
	if err := srv.LoadFromDisk(); err != nil {
		return sharegw.ServerConfigView{}, sharegw.ModePorts{}, false, err
	}
	view, ports, err := srv.UpdateServerConfig(in)
	if err != nil {
		return view, ports, false, err
	}
	srv.ShutdownListeners()

	daemonSynced := pushServerUpdateToDaemon(in, routerPort)
	return view, ports, daemonSynced, nil
}

// RevokeSessions clears one or all Server Mode sessions on disk and notifies the running daemon if online.
func RevokeSessions(sessionKey string, routerPort int) (int, sharegw.ServerConfigView, bool, error) {
	srv := sharegw.NewServer(sharegw.DefaultConfig())
	if err := srv.LoadFromDisk(); err != nil {
		return 0, sharegw.ServerConfigView{}, false, err
	}
	n, view := srv.RevokeServerSessions(sessionKey)
	srv.ShutdownListeners()

	synced := false
	if routerPort <= 0 {
		routerPort = 41999
	}
	payload, _ := json.Marshal(map[string]any{"sessionKey": strings.TrimSpace(sessionKey)})
	if ok, _ := postDaemonJSON(routerPort, "/api/share/server/revoke-sessions", payload); ok {
		synced = true
	}
	return n, view, synced, nil
}

// LoadStatus reads persisted Server Mode state and probes any running local daemon & Language Server.
func LoadStatus(routerPort int) (map[string]any, error) {
	if routerPort <= 0 {
		routerPort = 41999
	}
	srv := sharegw.NewServer(sharegw.DefaultConfig())
	if err := srv.LoadFromDisk(); err != nil {
		return nil, err
	}
	view := srv.GetServerConfigView()
	ports := srv.Ports()
	srv.ShutdownListeners()

	lsEP, lsFound := paths.DiscoverLSRuntime()
	daemonOnline, liveResp := getDaemonJSON(routerPort, "/api/share/server/config")
	if daemonOnline {
		if mSrv, ok := liveResp["server"].(map[string]any); ok {
			raw, _ := json.Marshal(mSrv)
			var liveView sharegw.ServerConfigView
			if json.Unmarshal(raw, &liveView) == nil {
				view = liveView
			}
		}
	}
	appInfo := paths.DetectApp("")
	svc := QueryServiceStatus()
	return map[string]any{
		"ok":           true,
		"daemonOnline": daemonOnline,
		"daemonPort":   routerPort,
		"lsConnected":  lsFound && lsEP.Port > 0,
		"lsPort":       lsEP.Port,
		"appInstalled": appInfo.Installed,
		"appDir":       appInfo.Dir,
		"appVersion":   appInfo.Version,
		"server":       view,
		"ports":        ports,
		"service":      svc,
	}, nil
}

// RenderNginxConfig returns a hardened TLS reverse-proxy server block for Nginx.
func RenderNginxConfig(domain string, port int, bindIP string) string {
	dom := strings.TrimSpace(strings.ToLower(domain))
	dom = strings.TrimPrefix(dom, "https://")
	dom = strings.TrimPrefix(dom, "http://")
	if idx := strings.IndexByte(dom, '/'); idx >= 0 {
		dom = dom[:idx]
	}
	if dom == "" {
		dom = "portal.example.com"
	}
	if port < 1024 || port > 65535 {
		port = sharegw.DefaultServerPort
	}
	upstreamHost := strings.TrimSpace(bindIP)
	if upstreamHost == "" || upstreamHost == "0.0.0.0" || upstreamHost == "::" {
		upstreamHost = "127.0.0.1"
	}
	if strings.Contains(upstreamHost, ":") && !strings.HasPrefix(upstreamHost, "[") {
		upstreamHost = "[" + upstreamHost + "]"
	}
	return fmt.Sprintf(`# Optional brute-force protection at Nginx edge (place limit_req_zone in http{} block):
# limit_req_zone $binary_remote_addr zone=ag_login:10m rate=10r/m;

server {
    listen 80;
    server_name %s;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name %s;
    server_tokens off;

    ssl_certificate     /etc/letsencrypt/live/%s/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/%s/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "same-origin" always;

    gzip on;
    gzip_vary on;
    gzip_types application/javascript text/css application/json image/svg+xml text/plain;

    client_max_body_size 32m;

    # location = /_auth/login {
    #     limit_req zone=ag_login burst=5 nodelay;
    #     proxy_pass http://%s:%d;
    #     proxy_http_version 1.1;
    #     proxy_set_header Host $host;
    #     proxy_set_header X-Real-IP $remote_addr;
    #     proxy_set_header X-Forwarded-For $remote_addr;
    #     proxy_set_header X-Forwarded-Proto $scheme;
    # }

    location / {
        proxy_pass http://%s:%d;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        proxy_buffering off;
        proxy_hide_header X-Powered-By;
    }
}
`, dom, dom, dom, dom, upstreamHost, port, upstreamHost, port)
}

// BuildSystemdUnit renders a systemd unit file for always-on Server Mode execution.
func BuildSystemdUnit(turboExe string, routerPort int, withApp bool, appDir string, systemWide bool) string {
	exe := strings.TrimSpace(turboExe)
	if exe == "" {
		exe = "antigravity-turbo"
	}
	if routerPort <= 0 {
		routerPort = 41999
	}
	execArgs := fmt.Sprintf("%q server run --port %d --with-app=%v", exe, routerPort, withApp)
	if strings.TrimSpace(appDir) != "" {
		execArgs += fmt.Sprintf(" --app-dir %q", strings.TrimSpace(appDir))
	}
	wantedBy := "default.target"
	envHomeLine := ""
	if systemWide {
		wantedBy = "multi-user.target"
		homeDir := strings.TrimSpace(paths.HomeDir())
		if homeDir == "" {
			homeDir = "/root"
		}
		envHomeLine = fmt.Sprintf("WorkingDirectory=%s\nEnvironment=HOME=%s\n", homeDir, homeDir)
	}
	return fmt.Sprintf(`[Unit]
Description=Antigravity Server Mode Always-On Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
%sExecStart=%s
Restart=always
RestartSec=3
TimeoutStopSec=15
KillMode=control-group
NoNewPrivileges=true
UMask=0077
LimitNOFILE=65536
Environment=GOMEMLIMIT=256MiB
Environment=GOGC=50

[Install]
WantedBy=%s
`, envHomeLine, execArgs, wantedBy)
}

func pushServerUpdateToDaemon(in sharegw.ServerUpdateInput, routerPort int) bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return false
	}
	if routerPort <= 0 {
		routerPort = 41999
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return false
	}
	ok, _ := postDaemonJSON(routerPort, "/api/share/server/update", raw)
	return ok
}

func readDaemonToken(routerPort int) string {
	if tok := strings.TrimSpace(os.Getenv("AGY_SESSION_TOKEN")); tok != "" {
		return tok
	}
	if tok := accounts.ReadRouterSessionToken(); tok != "" {
		return tok
	}
	fp := filepath.Join(paths.ConfigDir(), "router_session.json")
	if raw, err := os.ReadFile(fp); err == nil {
		var doc struct {
			Token string `json:"token"`
		}
		if json.Unmarshal(raw, &doc) == nil {
			return strings.TrimSpace(doc.Token)
		}
	}
	_ = routerPort
	return ""
}

func postDaemonJSON(routerPort int, path string, body []byte) (bool, map[string]any) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return false, nil
	}
	tok := readDaemonToken(routerPort)
	if tok == "" {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", routerPort, path), bytes.NewReader(body))
	if err != nil {
		return false, nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Agy-Session-Token", tok)
	resp, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return false, nil
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	return resp.StatusCode >= 200 && resp.StatusCode < 300, doc
}

func getDaemonJSON(routerPort int, path string) (bool, map[string]any) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return false, nil
	}
	tok := readDaemonToken(routerPort)
	if tok == "" {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d%s", routerPort, path), nil)
	if err != nil {
		return false, nil
	}
	req.Header.Set("X-Agy-Session-Token", tok)
	resp, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return false, nil
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	return resp.StatusCode >= 200 && resp.StatusCode < 300, doc
}
