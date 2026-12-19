package gateway

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

type proxyCheckResult struct {
	URL           string `json:"url"`
	RedactedProxy string `json:"redactedProxy"`
	Source        string `json:"source"`
	Label         string `json:"label,omitempty"`
	OK            bool   `json:"ok"`
	Blocked403    bool   `json:"blocked403"`
	StatusCode    int    `json:"statusCode"`
	LatencyMs     int64  `json:"latencyMs"`
	Error         string `json:"error,omitempty"`
}

type proxyProbeSnapshot struct {
	VPNStatus         string
	ActiveProxy       string
	ViaTun            bool
	LastStatusCode    int
	LastError         string
	Scanning          bool
	CheckedCandidates []proxyCheckResult
}

func (d *DaemonServer) resetAllProxyState() {
	d.httpMu.Lock()
	for _, cli := range d.cachedClients {
		if hc, ok := cli.(*http.Client); ok {
			hc.CloseIdleConnections()
		}
	}
	d.cachedClients = nil
	d.httpMu.Unlock()
	invalidateProxyConfigCache()
	accounts.ResetProxyTransportPools()
	egress.ResetTransportPool("")
	netprobe.ResetCache()
}

func tunSignature(rep netprobe.Report) string {
	return fmt.Sprintf("%v|%s", rep.TunActive, strings.Join(rep.TunNames, ","))
}

func (d *DaemonServer) healAccountsAfterVPNRecoveryAsync() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		accounts.ClearTransientHTTPErrors()
		return
	}
	go func() {
		accounts.ClearTransientHTTPErrors()
		_, _ = accounts.RefreshAll(false)
		accounts.InvalidateCache()
		_ = d.refreshLSModelsAsync()
	}()
}

func (d *DaemonServer) recordProxyRuntimeFailure(statusCode int, errMsg string) {
	msg := strings.TrimSpace(redact.Text(errMsg))
	if msg == "" {
		if statusCode > 0 {
			msg = "HTTP " + strconv.Itoa(statusCode)
		} else {
			msg = "upstream unreachable"
		}
	}
	rep := netprobe.Discover()
	d.proxyMu.Lock()
	wasDisconnected := d.lastProxyState != nil && d.lastProxyState.VPNStatus == "vpn_disconnected"
	snap := d.lastProxyState
	if snap == nil {
		snap = &proxyProbeSnapshot{}
		d.lastProxyState = snap
	}
	snap.VPNStatus = "vpn_disconnected"
	snap.ViaTun = rep.TunActive
	snap.LastStatusCode = statusCode
	snap.LastError = msg
	snap.Scanning = false
	d.lastNetWall = time.Now()
	d.lastTunSig = tunSignature(rep)
	d.proxyMu.Unlock()

	if !wasDisconnected {
		dlog.Warnf("proxy_status transitioned to vpn_disconnected code=%d tun=%v err=%s", statusCode, rep.TunActive, msg)
		d.EmitUIEvent(UIEvent{Type: "proxy_status", Reason: "vpn_disconnected", Message: msg})
	}
}

func (d *DaemonServer) recordProxyRuntimeSuccess(statusCode int) {
	rep := netprobe.Discover()
	d.proxyMu.Lock()
	snap := d.lastProxyState
	wasDisconnected := snap != nil && snap.VPNStatus == "vpn_disconnected"
	if snap == nil {
		snap = &proxyProbeSnapshot{}
		d.lastProxyState = snap
	}
	if snap.VPNStatus != "ok" || snap.LastError != "" || snap.ViaTun != rep.TunActive {
		snap.VPNStatus = "ok"
		snap.ViaTun = rep.TunActive
		if statusCode > 0 {
			snap.LastStatusCode = statusCode
		}
		snap.LastError = ""
		snap.Scanning = false
	}
	d.lastNetWall = time.Now()
	d.lastTunSig = tunSignature(rep)
	d.proxyMu.Unlock()

	if wasDisconnected {
		dlog.Infof("proxy_status recovered to ok (tun=%v)", rep.TunActive)
		d.healAccountsAfterVPNRecoveryAsync()
		d.EmitUIEvent(UIEvent{Type: "proxy_status", Reason: "ok"})
	}
}

func (d *DaemonServer) discoverForStatusPoll() netprobe.Report {
	d.proxyMu.Lock()
	shouldFresh := (d.lastProxyState != nil && d.lastProxyState.VPNStatus == "vpn_disconnected") ||
		(!d.lastNetWall.IsZero() && time.Since(d.lastNetWall) > 20*time.Second)
	recentReset := !d.lastStatusReset.IsZero() && time.Since(d.lastStatusReset) < 3*time.Second
	if shouldFresh && !recentReset {
		d.lastStatusReset = time.Now()
		d.proxyMu.Unlock()
		netprobe.ResetCache()
	} else {
		d.proxyMu.Unlock()
	}
	rep := netprobe.Discover()
	d.syncNetworkTopology(rep)
	return rep
}

func (d *DaemonServer) syncNetworkTopology(rep netprobe.Report) {
	curSig := tunSignature(rep)
	now := time.Now()

	d.proxyMu.Lock()
	prevSig := d.lastTunSig
	prevWall := d.lastNetWall
	d.lastTunSig = curSig
	d.lastNetWall = now

	tunChanged := prevSig != "" && prevSig != curSig
	wallJump := !prevWall.IsZero() && now.Sub(prevWall) > 20*time.Second
	if !tunChanged && !wallJump {
		d.proxyMu.Unlock()
		return
	}
	needProbe := false
	if d.lastProxyState != nil && d.lastProxyState.VPNStatus == "vpn_disconnected" && (rep.TunActive || wallJump) {
		d.lastProxyState.ViaTun = rep.TunActive
		if !d.probeInFlight {
			d.lastProxyState.Scanning = true
			needProbe = true
		}
	}
	d.proxyMu.Unlock()

	d.resetAllProxyState()
	dlog.Infof("network topology changed (tunChanged=%v wallJump=%v tun=%v); reset proxy pools", tunChanged, wallJump, rep.TunNames)
	if needProbe {
		d.probeActiveConnectionAsync()
	}
}

func (d *DaemonServer) probeActiveConnectionAsync() {
	d.proxyMu.Lock()
	if d.probeInFlight {
		d.proxyMu.Unlock()
		return
	}
	d.probeInFlight = true
	d.proxyMu.Unlock()

	runProbe := func() {
		defer func() {
			d.proxyMu.Lock()
			d.probeInFlight = false
			if d.lastProxyState != nil {
				d.lastProxyState.Scanning = false
			}
			d.proxyMu.Unlock()
		}()
		rep := netprobe.Discover()
		dryTest := os.Getenv("ANTIGRAVITY_TEST") == "1" && d.upstreamOrigin == "" && d.upstreamClient == nil
		var probeRes proxyCheckResult
		if dryTest {
			probeRes = proxyCheckResult{
				URL:           "direct",
				RedactedProxy: "direct",
				Source:        "tun",
				OK:            rep.TunActive,
				StatusCode:    200,
			}
		} else {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			probeRes = d.probeProxyTarget(ctx, readActiveProxyClientOptions(false), "auto-probe", "Active Route")
		}
		vpnStat := "vpn_disconnected"
		if probeRes.OK {
			vpnStat = "ok"
		}
		d.proxyMu.Lock()
		wasDisc := d.lastProxyState != nil && d.lastProxyState.VPNStatus == "vpn_disconnected"
		d.lastProxyState = &proxyProbeSnapshot{
			VPNStatus:         vpnStat,
			ActiveProxy:       probeRes.RedactedProxy,
			ViaTun:            rep.TunActive,
			LastStatusCode:    probeRes.StatusCode,
			LastError:         probeRes.Error,
			Scanning:          false,
			CheckedCandidates: []proxyCheckResult{probeRes},
		}
		d.proxyMu.Unlock()
		if probeRes.OK && wasDisc {
			d.healAccountsAfterVPNRecoveryAsync()
			d.EmitUIEvent(UIEvent{Type: "proxy_status", Reason: "ok"})
		}
	}

	if os.Getenv("ANTIGRAVITY_TEST") == "1" && d.upstreamOrigin == "" && d.upstreamClient == nil {
		runProbe()
		return
	}
	go runProbe()
}

func (d *DaemonServer) scanProxyCandidates(ctx context.Context, rep netprobe.Report, allowDirect, dryTest bool) ([]proxyCheckResult, *proxyCheckResult) {
	type scanTask struct {
		url    string
		source string
		label  string
		direct bool
		run    bool
	}
	var tasks []scanTask
	seen := map[string]bool{}
	addDirect := func() {
		src := "direct"
		lbl := "Direct"
		if rep.TunActive && len(rep.TunNames) > 0 {
			src = "tun:" + rep.TunNames[0]
			lbl = "TUN (" + rep.TunNames[0] + ")"
		}
		tasks = append(tasks, scanTask{url: "direct", source: src, label: lbl, direct: true, run: true})
	}

	// When TUN (e.g. Mihomo / Throne / Kiri) is active, probe direct/TUN first even if local ports are open.
	if rep.TunActive {
		addDirect()
	}
	// Also include the currently saved explicit proxy URL if not already in discovered candidates.
	if savedURL := readActiveProxyURL(); savedURL != "" {
		redSaved := redact.ProxyURL(savedURL)
		seen[redSaved] = true
		tasks = append(tasks, scanTask{url: savedURL, source: "saved", label: "Configured", run: true})
	}
	for _, c := range rep.Candidates {
		redURL := redact.ProxyURL(c.URL)
		if seen[redURL] {
			continue
		}
		seen[redURL] = true
		tasks = append(tasks, scanTask{url: c.URL, source: c.Source, label: c.Label, run: c.Running})
	}
	if !rep.TunActive && len(tasks) == 0 {
		addDirect()
	}

	results := make([]proxyCheckResult, len(tasks))
	var wg sync.WaitGroup
	for i, task := range tasks {
		wg.Add(1)
		go func(idx int, t scanTask) {
			defer wg.Done()
			if t.direct {
				if dryTest {
					results[idx] = proxyCheckResult{
						URL: "direct", RedactedProxy: "direct", Source: t.source, Label: t.label, OK: true, StatusCode: 200,
					}
					return
				}
				results[idx] = d.probeProxyTarget(ctx, egress.ClientOptions{
					ProxyURL: "direct", Timeout: 4 * time.Second, AllowLoopback: true,
				}, t.source, t.label)
				return
			}
			redURL := redact.ProxyURL(t.url)
			if dryTest {
				results[idx] = proxyCheckResult{
					URL: redURL, RedactedProxy: redURL, Source: t.source, Label: t.label,
					OK: t.run, StatusCode: 200,
				}
				return
			}
			results[idx] = d.probeProxyTarget(ctx, egress.ClientOptions{
				ProxyURL: t.url, Timeout: 4 * time.Second, AllowLoopback: true,
			}, t.source, t.label)
		}(i, task)
	}
	wg.Wait()

	var winning *proxyCheckResult
	for i := range results {
		if winning == nil && results[i].OK {
			cp := results[i]
			winning = &cp
		}
	}
	if !rep.TunActive && allowDirect && winning == nil {
		var dRes proxyCheckResult
		if dryTest {
			dRes = proxyCheckResult{URL: "direct", RedactedProxy: "direct", Source: "direct", Label: "Direct", OK: true, StatusCode: 200}
		} else {
			dRes = d.probeProxyTarget(ctx, egress.ClientOptions{
				ProxyURL: "direct", Timeout: 4 * time.Second, AllowLoopback: true,
			}, "direct", "Direct")
		}
		results = append(results, dRes)
		if dRes.OK {
			cp := dRes
			winning = &cp
		}
	}
	return results, winning
}

func (d *DaemonServer) buildProxyStatusPayload(rep netprobe.Report) map[string]any {
	for i := range rep.Candidates {
		rep.Candidates[i].URL = redact.ProxyURL(rep.Candidates[i].URL)
	}
	cfg := readSanitizedProxyMap()
	mode, _ := cfg["mode"].(string)
	if mode == "" {
		mode = "auto"
	}
	activeProxy, _ := cfg["url"].(string)
	if activeProxy == "" {
		if mode == "direct" || mode == "tun" {
			activeProxy = "direct"
		} else if len(rep.Candidates) > 0 && rep.Candidates[0].Running {
			activeProxy = rep.Candidates[0].URL
		} else if rep.TunActive {
			activeProxy = "direct"
		} else {
			activeProxy = "auto"
		}
	}
	primaryIface := ""
	if len(rep.TunNames) > 0 {
		primaryIface = rep.TunNames[0]
	}
	viaTun := rep.TunActive && (mode == "direct" || mode == "tun" || (mode == "auto" && (activeProxy == "direct" || activeProxy == "auto")))

	d.proxyMu.Lock()
	snap := d.lastProxyState
	d.proxyMu.Unlock()

	vpnStatus := "unknown"
	lastCode := 0
	lastErr := ""
	scanning := false
	var checked []proxyCheckResult
	if snap != nil {
		vpnStatus = snap.VPNStatus
		if snap.ActiveProxy != "" {
			activeProxy = snap.ActiveProxy
		}
		if snap.ViaTun {
			viaTun = true
		}
		lastCode = snap.LastStatusCode
		lastErr = snap.LastError
		scanning = snap.Scanning
		if len(snap.CheckedCandidates) > 0 {
			checked = append(checked, snap.CheckedCandidates...)
		}
	}
	if checked == nil {
		checked = []proxyCheckResult{}
	}
	if vpnStatus == "unknown" && (viaTun || (activeProxy != "" && activeProxy != "auto" && activeProxy != "direct")) {
		vpnStatus = "ok"
	}
	return map[string]any{
		"ok":                true,
		"vpnStatus":         vpnStatus,
		"activeProxy":       activeProxy,
		"viaTun":            viaTun,
		"tun":               map[string]any{"active": rep.TunActive, "primaryInterface": primaryIface, "interfaces": rep.TunNames, "defaultRoute": rep.TunActive},
		"lastStatusCode":    lastCode,
		"lastError":         lastErr,
		"scanning":          scanning,
		"checkedCandidates": checked,
		"config":            cfg,
		"mode":              mode,
		"activeUrl":         cfg["url"],
		"tunActive":         rep.TunActive,
		"tunNames":          rep.TunNames,
		"candidates":        rep.Candidates,
	}
}

func (d *DaemonServer) probeProxyTarget(ctx context.Context, proxyOpts egress.ClientOptions, source, label string) proxyCheckResult {
	redacted := redact.ProxyURL(proxyOpts.ProxyURL)
	if redacted == "" {
		if proxyOpts.AutoProxy {
			redacted = "auto"
		} else {
			redacted = "direct"
		}
	}
	res := proxyCheckResult{
		URL:           redacted,
		RedactedProxy: redacted,
		Source:        source,
		Label:         label,
	}
	var client HTTPDoer
	var cErr error
	if d.upstreamClient != nil {
		client = d.upstreamClient
	} else {
		client, cErr = egress.NewHTTPClientWithOptions(proxyOpts)
	}
	if cErr != nil {
		res.Error = redact.Text(cErr.Error())
		return res
	}
	pCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	t0 := time.Now()
	req, _ := http.NewRequestWithContext(pCtx, http.MethodHead, d.getUpstreamOrigin()+"/v1internal", nil)
	resp, err := client.Do(req)
	res.LatencyMs = time.Since(t0).Milliseconds()
	if err != nil {
		res.Error = redact.Text(err.Error())
		return res
	}
	_ = resp.Body.Close()
	res.StatusCode = resp.StatusCode
	res.Blocked403 = resp.StatusCode == http.StatusForbidden
	res.OK = !res.Blocked403 && resp.StatusCode < 500
	if res.Blocked403 {
		res.Error = "HTTP 403"
	} else if !res.OK {
		res.Error = "HTTP " + strconv.Itoa(resp.StatusCode)
	}
	return res
}
