package gateway

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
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
