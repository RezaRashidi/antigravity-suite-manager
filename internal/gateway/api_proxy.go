package gateway

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func readSanitizedProxyMap() map[string]any {
	cfg := map[string]any{"mode": "auto", "enabled": false, "url": "", "protocol": "socks5", "host": "127.0.0.1", "port": 1080, "hasPassword": false}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if u, _ := cfg["url"].(string); u != "" {
		cfg["url"] = redact.ProxyURL(u)
	}
	if p, _ := cfg["password"].(string); p != "" {
		cfg["hasPassword"] = true
		cfg["password"] = "***"
	}
	return cfg
}

func (d *DaemonServer) handleProxyStatus(w http.ResponseWriter, _ *http.Request) {
	rep := netprobe.Discover()
	w.Header().Set("Cache-Control", "no-store")
	writeJSONDaemon(w, http.StatusOK, d.buildProxyStatusPayload(rep))
}

func (d *DaemonServer) handleProxyScan(w http.ResponseWriter, r *http.Request) {
	var bodyMap map[string]any
	if r.Method == http.MethodPost && r.Body != nil {
		m, ok := decodeBodyMap(w, r)
		if !ok {
			return
		}
		bodyMap = m
	}
	switchToAuto, _ := boolField(bodyMap, "switchToAuto")
	netprobe.ResetCache()
	rep := netprobe.Discover()

	dryTest := os.Getenv("ANTIGRAVITY_TEST") == "1" && d.upstreamOrigin == "" && d.upstreamClient == nil
	var results []proxyCheckResult
	var winning *proxyCheckResult

	for _, c := range rep.Candidates {
		redURL := redact.ProxyURL(c.URL)
		if dryTest {
			rItem := proxyCheckResult{
				URL: redURL, RedactedProxy: redURL, Source: c.Source, Label: c.Label,
				OK: c.Running, StatusCode: 200,
			}
			results = append(results, rItem)
			if winning == nil && rItem.OK {
				cp := rItem
				winning = &cp
			}
			continue
		}
		rItem := d.probeProxyTarget(r.Context(), egress.ClientOptions{
			ProxyURL: c.URL, Timeout: 4 * time.Second, AllowLoopback: true,
		}, c.Source, c.Label)
		results = append(results, rItem)
		if winning == nil && rItem.OK {
			cp := rItem
			winning = &cp
		}
	}
	if len(results) == 0 {
		if dryTest {
			results = append(results, proxyCheckResult{
				URL: "direct", RedactedProxy: "direct", Source: "direct", OK: true, StatusCode: 200,
			})
		} else {
			src := "direct"
			if rep.TunActive && len(rep.TunNames) > 0 {
				src = "tun:" + rep.TunNames[0]
			}
			rItem := d.probeProxyTarget(r.Context(), egress.ClientOptions{
				ProxyURL: "direct", Timeout: 4 * time.Second, AllowLoopback: true,
			}, src, "Direct")
			results = append(results, rItem)
			if rItem.OK {
				cp := rItem
				winning = &cp
			}
		}
	}

	if switchToAuto && winning != nil {
		fp := paths.ProxyConfigPath()
		cfg := map[string]any{"mode": "auto", "enabled": true, "url": ""}
		if raw, err := json.MarshalIndent(cfg, "", "  "); err == nil {
			_ = safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600)
			d.resetAllProxyState()
		}
	}

	vpnStat := "vpn_disconnected"
	lastCode := 0
	lastErr := ""
	activePx := "direct"
	if winning != nil {
		vpnStat = "ok"
		lastCode = winning.StatusCode
		activePx = winning.RedactedProxy
	} else if len(results) > 0 {
		lastCode = results[0].StatusCode
		lastErr = results[0].Error
		if dryTest && results[0].OK {
			vpnStat = "ok"
		}
	}
	d.proxyMu.Lock()
	d.lastProxyState = &proxyProbeSnapshot{
		VPNStatus:         vpnStat,
		ActiveProxy:       activePx,
		ViaTun:            rep.TunActive,
		LastStatusCode:    lastCode,
		LastError:         lastErr,
		CheckedCandidates: results,
	}
	d.proxyMu.Unlock()

	st := d.buildProxyStatusPayload(rep)
	for i := range rep.Candidates {
		rep.Candidates[i].URL = redact.ProxyURL(rep.Candidates[i].URL)
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":      vpnStat == "ok",
		"viaTun":  rep.TunActive,
		"results": results,
		"report":  rep,
		"status":  st,
	})
}

func (d *DaemonServer) upstreamClientForTestOrLive(proxyURL string) (HTTPDoer, error) {
	if d.upstreamClient != nil {
		return d.upstreamClient, nil
	}
	clean := strings.TrimSpace(proxyURL)
	if clean == "" {
		return d.upstreamHTTPClient(d.getUpstreamOrigin(), false), nil
	}
	return egress.NewHTTPClientWithOptions(egress.ClientOptions{
		ProxyURL:      clean,
		AutoProxy:     false,
		Timeout:       15 * time.Second,
		AllowLoopback: true,
	})
}

func (d *DaemonServer) handleProxyTest(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	rawURL := buildProxyURLFromMap(m)
	mode := strings.ToLower(strField(m, "mode"))
	if rawURL != "" {
		parsedURL, vErr := validateProxyTestURL(rawURL)
		if vErr != nil {
			redErr := redact.ProxyURL(rawURL)
			writeJSONDaemon(w, http.StatusOK, map[string]any{
				"ok": false, "redactedProxy": redErr, "proxyUrl": redErr, "latencyMs": int64(0), "ms": int64(0), "blocked403": false, "error": vErr.Error(),
			})
			return
		}
		rawURL = mergeSavedProxyPasswordForTest(parsedURL, m)
	}
	redacted := redact.ProxyURL(rawURL)
	if redacted == "" {
		if mode == "direct" || mode == "tun" {
			redacted = "direct"
		} else {
			redacted = "auto"
		}
	}
	t0 := time.Now()
	var client HTTPDoer
	var cErr error
	if d.upstreamClient != nil {
		client = d.upstreamClient
	} else if rawURL != "" {
		client, cErr = d.upstreamClientForTestOrLive(rawURL)
	} else if mode == "direct" || mode == "tun" {
		client, cErr = egress.NewHTTPClientWithOptions(egress.ClientOptions{ProxyURL: "direct", AutoProxy: false, Timeout: 15 * time.Second, AllowLoopback: true})
	} else {
		client, cErr = egress.NewHTTPClientWithOptions(egress.ClientOptions{AutoProxy: true, Timeout: 15 * time.Second, AllowLoopback: true})
	}
	if cErr != nil {
		errTxt := redact.Text(cErr.Error())
		ms := time.Since(t0).Milliseconds()
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok": false, "redactedProxy": redacted, "proxyUrl": redacted, "latencyMs": ms, "ms": ms, "blocked403": false, "error": errTxt,
		})
		return
	}
	req, _ := http.NewRequestWithContext(r.Context(), http.MethodHead, d.getUpstreamOrigin()+"/v1internal", nil)
	resp, err := client.Do(req)
	ms := time.Since(t0).Milliseconds()
	if err != nil {
		errTxt := redact.Text(err.Error())
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok": false, "redactedProxy": redacted, "proxyUrl": redacted, "latencyMs": ms, "ms": ms, "blocked403": false, "error": errTxt,
		})
		return
	}
	_ = resp.Body.Close()
	blocked403 := resp.StatusCode == http.StatusForbidden
	okResp := !blocked403 && resp.StatusCode < 500
	var errStr string
	if blocked403 {
		errStr = "HTTP 403"
	} else if !okResp {
		errStr = "HTTP " + strconv.Itoa(resp.StatusCode)
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":            okResp,
		"statusCode":    resp.StatusCode,
		"blocked403":    blocked403,
		"redactedProxy": redacted,
		"proxyUrl":      redacted,
		"latencyMs":     ms,
		"ms":            ms,
		"error":         errStr,
	})
}

func buildProxyURLFromMap(m map[string]any) string {
	rawURL := strField(m, "url")
	if rawURL != "" {
		return rawURL
	}
	host := strField(m, "host")
	if host == "" {
		return ""
	}
	proto := strings.ToLower(strField(m, "protocol"))
	if proto == "" {
		proto = strings.ToLower(strField(m, "mode"))
	}
	if proto == "" || proto == "manual" || proto == "custom" {
		proto = "socks5"
	}
	u := &url.URL{Scheme: proto, Host: host}
	if p, ok := m["port"].(float64); ok && p > 0 {
		u.Host = net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(int(p)))
	} else if ps := strField(m, "port"); ps != "" {
		if pn, err := strconv.Atoi(ps); err == nil && pn > 0 {
			u.Host = net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(pn))
		}
	}
	if user := strField(m, "username"); user != "" {
		u.User = url.UserPassword(user, strField(m, "password"))
	}
	return u.String()
}

func validateProxyTestURL(rawURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL")
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("unsupported proxy protocol %q", scheme)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("invalid proxy URL")
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if host == "" {
		return nil, fmt.Errorf("invalid proxy host")
	}
	if host == "metadata.google.internal" || host == "metadata.goog" || host == "instance-data" {
		return nil, fmt.Errorf("refusing cloud metadata proxy host")
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || strings.EqualFold(ip.String(), "fd00:ec2::254") {
			return nil, fmt.Errorf("refusing cloud metadata or link-local proxy host")
		}
	}
	return u, nil
}

func normalizedProxyHostPort(u *url.URL) string {
	if u == nil {
		return ""
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if host == "" {
		return ""
	}
	port := strings.TrimSpace(u.Port())
	if port == "" {
		switch strings.ToLower(u.Scheme) {
		case "http":
			port = "80"
		case "https":
			port = "443"
		case "socks5", "socks5h":
			port = "1080"
		}
	}
	return net.JoinHostPort(host, port)
}

func mergeSavedProxyPasswordForTest(u *url.URL, m map[string]any) string {
	if u == nil {
		return ""
	}
	reqPass := strField(m, "password")
	var urlUser, urlPass string
	if u.User != nil {
		urlUser = u.User.Username()
		urlPass, _ = u.User.Password()
	}
	isMasked := urlPass == "***" || strings.Contains(urlPass, "***") || reqPass == "***" || strings.Contains(reqPass, "***")
	hasPassFlag, _ := boolField(m, "hasPassword")
	needsSaved := (urlPass == "" || urlPass == "***" || strings.Contains(urlPass, "***")) &&
		(reqPass == "" || reqPass == "***" || strings.Contains(reqPass, "***")) &&
		(isMasked || hasPassFlag || urlUser != "")
	if !needsSaved {
		return u.String()
	}
	var saved map[string]any
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &saved)
	}
	var savedHostPort, savedUser, savedPass string
	if saved != nil {
		savedPass = strField(saved, "password")
		savedUser = strField(saved, "username")
		if su, err := url.Parse(strField(saved, "url")); err == nil && su.Host != "" {
			savedHostPort = normalizedProxyHostPort(su)
			if su.User != nil {
				if savedUser == "" {
					savedUser = su.User.Username()
				}
				if p, ok := su.User.Password(); ok && savedPass == "" {
					savedPass = p
				}
			}
		} else if built := buildProxyURLFromMap(saved); built != "" {
			if su, err := url.Parse(built); err == nil && su.Host != "" {
				savedHostPort = normalizedProxyHostPort(su)
			}
		}
	}
	candHostPort := normalizedProxyHostPort(u)
	if savedPass != "" && savedHostPort != "" && candHostPort == savedHostPort {
		user := urlUser
		if user == "" {
			user = savedUser
		}
		if user != "" {
			u.User = url.UserPassword(user, savedPass)
		}
		return u.String()
	}
	// Fail closed on host/port mismatch: strip masked placeholder and never inject saved credentials.
	if isMasked && u.User != nil {
		if urlUser != "" {
			u.User = url.User(urlUser)
		} else {
			u.User = nil
		}
	}
	return u.String()
}

func (d *DaemonServer) handleProxyConfig(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	fp := paths.ProxyConfigPath()
	existing := map[string]any{}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &existing)
	}
	oldURL, _ := existing["url"].(string)
	oldPass, _ := existing["password"].(string)
	mode := strings.ToLower(strField(m, "mode"))
	if mode == "" {
		mode = "auto"
	}
	nextURL := redact.PreserveMasked(strField(m, "url"), oldURL)
	nextPass := redact.PreserveMasked(strField(m, "password"), oldPass)
	if nextURL == "" && (mode == "manual" || mode == "custom" || mode == "socks5" || mode == "socks5h" || mode == "http" || mode == "https") {
		tmp := map[string]any{"protocol": m["protocol"], "host": m["host"], "port": m["port"], "username": m["username"], "password": nextPass}
		nextURL = buildProxyURLFromMap(tmp)
	}
	if mode == "direct" || mode == "tun" {
		nextURL = ""
	}
	if nextURL != "" {
		if _, vErr := validateProxyTestURL(nextURL); vErr != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": vErr.Error()})
			return
		}
	}
	cfg := map[string]any{
		"mode":     mode,
		"enabled":  mode != "direct" && mode != "tun",
		"protocol": strField(m, "protocol"),
		"host":     strField(m, "host"),
		"port":     m["port"],
		"username": strField(m, "username"),
		"password": nextPass,
		"url":      nextURL,
	}
	raw, _ := json.MarshalIndent(cfg, "", "  ")
	if err := safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	d.resetAllProxyState()
	rep := netprobe.Discover()

	dryTest := os.Getenv("ANTIGRAVITY_TEST") == "1" && d.upstreamOrigin == "" && d.upstreamClient == nil
	var probeRes proxyCheckResult
	if dryTest {
		red := redact.ProxyURL(nextURL)
		if red == "" {
			red = mode
		}
		probeRes = proxyCheckResult{URL: red, RedactedProxy: red, Source: "saved", OK: true, StatusCode: 200}
	} else {
		pOpts := readActiveProxyClientOptions(false)
		probeRes = d.probeProxyTarget(r.Context(), pOpts, "saved", "Configured")
	}

	vpnStat := "ok"
	if !probeRes.OK {
		vpnStat = "vpn_disconnected"
	}
	d.proxyMu.Lock()
	d.lastProxyState = &proxyProbeSnapshot{
		VPNStatus:         vpnStat,
		ActiveProxy:       probeRes.RedactedProxy,
		ViaTun:            rep.TunActive,
		LastStatusCode:    probeRes.StatusCode,
		LastError:         probeRes.Error,
		CheckedCandidates: []proxyCheckResult{probeRes},
	}
	d.proxyMu.Unlock()

	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":          true,
		"error":       "",
		"probeResult": probeRes,
		"status":      d.buildProxyStatusPayload(rep),
	})
}
