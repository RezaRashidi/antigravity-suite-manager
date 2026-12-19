package gateway

import (
	"encoding/json"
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
		if parsed, err := url.Parse(strings.TrimSpace(u)); err == nil && parsed.Host != "" {
			if sc := strings.ToLower(parsed.Scheme); sc == "http" || sc == "https" || sc == "socks5" || sc == "socks5h" {
				if sc == "socks5h" {
					sc = "socks5"
				}
				cfg["protocol"] = sc
			}
			if h := strings.Trim(parsed.Hostname(), "[]"); h != "" {
				cfg["host"] = h
			}
			if ps := parsed.Port(); ps != "" {
				if pn, err := strconv.Atoi(ps); err == nil && pn > 0 && pn <= 65535 {
					cfg["port"] = pn
				}
			}
		}
		cfg["url"] = redact.ProxyURL(u)
	}
	if p, _ := cfg["password"].(string); p != "" {
		cfg["hasPassword"] = true
		cfg["password"] = "***"
	}
	return cfg
}

func (d *DaemonServer) handleProxyStatus(w http.ResponseWriter, _ *http.Request) {
	rep := d.discoverForStatusPoll()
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
	allowDirect, _ := boolField(bodyMap, "allowDirect")
	d.resetAllProxyState()
	rep := netprobe.Discover()

	dryTest := os.Getenv("ANTIGRAVITY_TEST") == "1" && d.upstreamOrigin == "" && d.upstreamClient == nil
	results, winning := d.scanProxyCandidates(r.Context(), rep, allowDirect, dryTest)

	if switchToAuto && winning != nil {
		fp := paths.ProxyConfigPath()
		cfg := map[string]any{"mode": "auto", "enabled": true, "url": ""}
		if raw, err := json.MarshalIndent(cfg, "", "  "); err == nil {
			_ = safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600)
			d.resetAllProxyState()
		}
		d.healAccountsAfterVPNRecoveryAsync()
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
	d.lastTunSig = tunSignature(rep)
	d.lastNetWall = time.Now()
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
	rawInURL := strField(m, "url")
	inHost := strField(m, "host")
	inProto := strings.ToLower(strField(m, "protocol"))
	inUser := strField(m, "username")
	inPass := strField(m, "password")
	nextPass := ""
	nextURL := ""
	switch mode {
	case "direct", "tun", "auto":
		nextURL = ""
		nextPass = redact.PreserveMasked(inPass, oldPass)
	default:
		if rawInURL != "" {
			nextURL = redact.PreserveMasked(rawInURL, oldURL)
			if parsed, err := url.Parse(nextURL); err == nil && parsed.Host != "" {
				if inProto == "" {
					inProto = strings.ToLower(parsed.Scheme)
				}
				if inHost == "" {
					inHost = strings.Trim(parsed.Hostname(), "[]")
				}
				if m["port"] == nil {
					if ps := parsed.Port(); ps != "" {
						if pn, pErr := strconv.Atoi(ps); pErr == nil && pn > 0 && pn <= 65535 {
							m["port"] = pn
						}
					}
				}
				if inUser == "" && parsed.User != nil {
					inUser = parsed.User.Username()
				}
				if parsed.User != nil {
					if pw, hasPW := parsed.User.Password(); hasPW && pw != "" {
						nextPass = pw
					}
				}
			}
			if nextPass == "" {
				nextPass = redact.PreserveMasked(inPass, oldPass)
			}
		} else if inHost != "" {
			// Rebuild URL from structured host/port/protocol so changing port never stays stuck on oldURL.
			tmp := map[string]any{"protocol": inProto, "mode": mode, "host": inHost, "port": m["port"], "username": inUser, "password": ""}
			candBuilt := buildProxyURLFromMap(tmp)
			if candParsed, err := url.Parse(candBuilt); err == nil && candParsed.Host != "" {
				// Preserve saved password only when host:port matches the previous saved proxy (fail-closed).
				oldParsed, oldErr := url.Parse(strings.TrimSpace(oldURL))
				if oldErr == nil && oldParsed.Host != "" && normalizedProxyHostPort(candParsed) == normalizedProxyHostPort(oldParsed) {
					nextPass = redact.PreserveMasked(inPass, oldPass)
				} else {
					nextPass = inPass
				}
				tmp["password"] = nextPass
				nextURL = buildProxyURLFromMap(tmp)
			} else {
				writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid proxy host or port"})
				return
			}
		} else {
			nextURL = oldURL
			nextPass = redact.PreserveMasked(inPass, oldPass)
		}
	}
	if nextURL != "" {
		if parsed, vErr := validateProxyTestURL(nextURL); vErr != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": vErr.Error()})
			return
		} else if ps := parsed.Port(); ps != "" {
			if pn, pErr := strconv.Atoi(ps); pErr != nil || pn < 1 || pn > 65535 {
				writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "proxy port must be between 1 and 65535"})
				return
			}
		}
	}
	cfg := map[string]any{
		"mode":     mode,
		"enabled":  mode != "direct" && mode != "tun",
		"protocol": inProto,
		"host":     inHost,
		"port":     m["port"],
		"username": inUser,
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
	d.lastTunSig = tunSignature(rep)
	d.lastNetWall = time.Now()
	d.proxyMu.Unlock()

	if probeRes.OK {
		d.healAccountsAfterVPNRecoveryAsync()
	}

	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":          true,
		"error":       "",
		"probeResult": probeRes,
		"status":      d.buildProxyStatusPayload(rep),
	})
}
