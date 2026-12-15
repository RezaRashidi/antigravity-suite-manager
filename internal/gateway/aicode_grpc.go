package gateway

import (
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
)

func isAiCodeGRPCPath(p string) bool {
	return strings.HasPrefix(p, "/google.gca.aicode.") || strings.HasPrefix(p, "/google.cloud.businessaicode.")
}

func resolveActiveGoogleAccount(store *accounts.CachedStore) *accounts.RawAccountRecord {
	if store == nil {
		return nil
	}
	cand, _ := store.ResolveAccountForCascade("", "")
	if cand != nil && (cand.Provider == "google_oauth" || cand.Provider == "") {
		return cand
	}
	for _, g := range store.Ordered {
		if g != nil && (g.Provider == "google_oauth" || g.Provider == "") && g.AccessToken.Raw() != "" {
			return g
		}
	}
	return nil
}

func isGRPCHopHeader(k string) bool {
	switch strings.ToLower(k) {
	case "connection", "proxy-connection", "keep-alive", "transfer-encoding", "upgrade", "host", "te", "content-length", "trailer":
		return true
	default:
		return false
	}
}

func (d *DaemonServer) handleAiCodeGRPC(w http.ResponseWriter, r *http.Request) {
	reqPath := r.URL.Path
	origin := d.getUpstreamOriginForPath(reqPath)
	targetURL := origin + reqPath
	if r.URL.RawQuery != "" {
		targetURL += "?" + r.URL.RawQuery
	}

	var bodyReader io.Reader
	if r.Body != nil {
		bodyReader = r.Body
	}
	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, bodyReader)
	if err != nil {
		writeGRPCUnavailable(w, err.Error())
		return
	}
	for k, vals := range r.Header {
		if isGRPCHopHeader(k) {
			continue
		}
		for _, v := range vals {
			upReq.Header.Add(k, v)
		}
	}

	store := accounts.GetCachedStore()
	if cand := resolveActiveGoogleAccount(store); cand != nil {
		tok := cand.AccessToken.Raw()
		if tok == "" || (!cand.Expiry.IsZero() && time.Until(cand.Expiry) < 2*time.Minute) {
			if fresh, rErr := accounts.RefreshGoogleTokenSingleflight(r.Context(), d.googleRefreshHTTPClient(), cand, false); rErr == nil && fresh != "" {
				tok = fresh
			}
		}
		if tok != "" {
			upReq.Header.Set("Authorization", "Bearer "+tok)
		}
		if upReq.Header.Get("X-Aicode-Account-Track") == "" && accounts.NeedsConsumerAccountTrack(cand) {
			upReq.Header.Set("X-Aicode-Account-Track", "consumer")
		}
	}

	client := d.upstreamHTTPClientMode(targetURL, false, false)
	resp, err := client.Do(upReq)
	if err != nil {
		_, _ = errlog.Log(errlog.Record{
			Source:   "go_daemon",
			Category: "proxy_grpc",
			Phase:    "upstream",
			Path:     reqPath,
			Error:    "aicode gRPC upstream failed: " + err.Error(),
		}, errlog.Options{})
		writeGRPCUnavailable(w, "aicode upstream error: "+err.Error())
		return
	}
	defer func() { _ = resp.Body.Close() }()

	for k, vals := range resp.Header {
		if isGRPCHopHeader(k) {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	flusher, canFlush := w.(http.Flusher)
	if canFlush {
		flusher.Flush()
	}

	buf := make([]byte, 32*1024)
	for {
		n, rErr := resp.Body.Read(buf)
		if n > 0 {
			if _, wErr := w.Write(buf[:n]); wErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if rErr != nil {
			break
		}
	}

	for k, vals := range resp.Trailer {
		for _, v := range vals {
			w.Header().Add(http.TrailerPrefix+k, v)
		}
	}
}

func writeGRPCUnavailable(w http.ResponseWriter, msg string) {
	w.Header().Set("Content-Type", "application/grpc")
	w.Header().Set("Grpc-Status", "14")
	w.Header().Set("Grpc-Message", msg)
	w.WriteHeader(http.StatusOK)
}
