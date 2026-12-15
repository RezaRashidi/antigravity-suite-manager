package gateway

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

type corrCtxKey struct{}

// WithCorrelationID binds a request correlation ID into ctx.
func WithCorrelationID(ctx context.Context, corrID string) context.Context {
	if ctx == nil || strings.TrimSpace(corrID) == "" {
		return ctx
	}
	return context.WithValue(ctx, corrCtxKey{}, strings.TrimSpace(corrID))
}

// CorrelationIDFromContext returns the correlation ID attached to ctx, if any.
func CorrelationIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(corrCtxKey{}).(string); ok {
		return v
	}
	return ""
}

// CorrelationIDFromRequest extracts a test/client correlation ID or mints a fresh CORR-XXXXXXXX value.
func CorrelationIDFromRequest(r *http.Request) string {
	if r != nil {
		for _, hdr := range []string{"X-Antigravity-Corr-Id", "X-Agy-Test-Corr", "X-Request-Id"} {
			if v := strings.TrimSpace(r.Header.Get(hdr)); v != "" && len(v) <= 96 {
				return v
			}
		}
	}
	var b [4]byte
	_, _ = rand.Read(b[:])
	return "CORR-" + strings.ToUpper(hex.EncodeToString(b[:]))
}

func resolveProxySourceLabel(proxyRaw string) string {
	rep := netprobe.Discover()
	if rep.TunActive {
		return "tun"
	}
	low := strings.ToLower(strings.TrimSpace(proxyRaw))
	switch {
	case strings.HasPrefix(low, "socks"):
		return "socks5"
	case strings.HasPrefix(low, "http"):
		return "http_proxy"
	case os.Getenv("HTTPS_PROXY") != "" || os.Getenv("HTTP_PROXY") != "" || os.Getenv("ALL_PROXY") != "":
		return "env"
	default:
		return "direct"
	}
}

func logGatewayRoutingDecision(ctx context.Context, cascadeID, model, requestedAccount, actualAccount string, attempt int, rebind bool, primaryRank, actualRank int) {
	corrID := CorrelationIDFromContext(ctx)
	if cascadeID == "" {
		cascadeID = corrID
	}
	reason := fmt.Sprintf("failover_rank_%d_to_%d_keep_bind", primaryRank, actualRank)
	if rebind {
		reason = fmt.Sprintf("failover_rank_%d_to_%d_rebind", primaryRank, actualRank)
	}
	dlog.Infof("corr=%s routing_decision model=%s from=%s to=%s attempt=%d reason=%s", corrID, model, requestedAccount, actualAccount, attempt, reason)
	_, _ = errlog.Log(errlog.Record{
		Source:           "go_daemon",
		Category:         "routing_decision",
		Phase:            "routing",
		CorrID:           corrID,
		CascadeID:        cascadeID,
		Model:            model,
		Account:          actualAccount,
		RequestedAccount: requestedAccount,
		ActualAccount:    actualAccount,
		FailoverChain:    []string{requestedAccount, actualAccount},
		Attempt:          attempt,
		Reason:           reason,
		Error:            fmt.Sprintf("failover from %s (rank=%d) to %s (rank=%d)", requestedAccount, primaryRank, actualAccount, actualRank),
	}, errlog.Options{})
}

func logGatewayStall(ctx context.Context, cascadeID, model, acctEmail, reason string, activeStreams int) {
	corrID := CorrelationIDFromContext(ctx)
	if cascadeID == "" {
		cascadeID = corrID
	}
	msg := fmt.Sprintf("stream watchdog abort (%s) activeStreams=%d", reason, activeStreams)
	dlog.Warnf("corr=%s stall acct=%s model=%s %s", corrID, acctEmail, model, msg)
	_, _ = errlog.Log(errlog.Record{
		Source:    "go_daemon",
		Category:  "stall",
		Phase:     "stream_watchdog",
		CorrID:    corrID,
		CascadeID: cascadeID,
		Model:     model,
		Account:   acctEmail,
		Reason:    reason,
		Error:     msg,
	}, errlog.Options{})
}

func logGatewayDialOrProxyError(ctx context.Context, reqPath, acctEmail, model, cascadeID string, err error) {
	if err == nil {
		return
	}
	corrID := CorrelationIDFromContext(ctx)
	if cascadeID == "" {
		cascadeID = corrID
	}
	proxyRaw := ""
	if cfg := readSanitizedProxyMap(); cfg != nil {
		proxyRaw, _ = cfg["url"].(string)
	}
	src := resolveProxySourceLabel(proxyRaw)
	dlog.Warnf("corr=%s proxy_error source=%s path=%s err=%v", corrID, src, reqPath, err)
	_, _ = errlog.Log(errlog.Record{
		Source:      "go_daemon",
		Category:    "proxy_error",
		Phase:       "upstream_dial",
		CorrID:      corrID,
		CascadeID:   cascadeID,
		Model:       model,
		Account:     acctEmail,
		Path:        reqPath,
		Proxy:       redact.ProxyURL(proxyRaw),
		ProxySource: src,
		Reason:      "upstream_transport_error",
		Error:       err.Error(),
	}, errlog.Options{})
}

func logGatewaySSEError(ctx context.Context, reqPath, acctEmail, prevEmail, model, cascadeID string, httpStatus int, sseErr *sseStreamError) string {
	if sseErr == nil {
		return ""
	}
	corrID := CorrelationIDFromContext(ctx)
	if cascadeID == "" {
		cascadeID = corrID
	}
	code := sseErr.Code
	if code <= 0 {
		code = httpStatus
	}
	reason := strings.TrimSpace(sseErr.Status)
	if reason == "" {
		reason = "sse_error"
	}
	msg := sseErr.Summary()
	dlog.Warnf("corr=%s sse_error acct=%s model=%s code=%d status=%s path=%s err=%s", corrID, acctEmail, model, code, reason, reqPath, msg)
	rec, _ := errlog.Log(errlog.Record{
		Source:           "go_daemon",
		Category:         "sse_error",
		Phase:            "upstream_sse",
		CorrID:           corrID,
		CascadeID:        cascadeID,
		Model:            model,
		Account:          acctEmail,
		RequestedAccount: prevEmail,
		ActualAccount:    acctEmail,
		StatusCode:       code,
		Reason:           reason,
		Path:             reqPath,
		Error:            msg,
		BodySnippet:      sseErr.Snippet,
	}, errlog.Options{})
	return rec.ErrorID
}

var (
	catalogShrinkMu    sync.Mutex
	prevPlaceholders   = map[string]string{}
	prevCatalogSummary = struct {
		count int
	}{}
)

func trackCatalogPlaceholderShrink(activeEmail string, finalModels map[string]any) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	cur := map[string]string{}
	for k, v := range finalModels {
		vm, ok := v.(map[string]any)
		if !ok {
			continue
		}
		ph, _ := vm["model"].(string)
		if strings.HasPrefix(ph, "MODEL_PLACEHOLDER_M12") || strings.HasPrefix(ph, "MODEL_PLACEHOLDER_M13") || strings.HasPrefix(ph, "MODEL_PLACEHOLDER_M14") {
			cur[ph] = k
		}
	}
	catalogShrinkMu.Lock()
	var dropped []string
	for ph, label := range prevPlaceholders {
		if _, ok := cur[ph]; !ok {
			dropped = append(dropped, fmt.Sprintf("%s(%s)", ph, label))
		}
	}
	prevTotal := prevCatalogSummary.count
	newTotal := len(finalModels)
	if len(cur) > 0 || newTotal > 0 {
		prevPlaceholders = cur
		prevCatalogSummary.count = newTotal
	}
	catalogShrinkMu.Unlock()

	if len(dropped) > 0 || (prevTotal >= 6 && newTotal <= 2) {
		sort.Strings(dropped)
		_, _ = errlog.Log(errlog.Record{
			Source:   "go_daemon",
			Category: "catalog_shrink",
			Phase:    "catalog_merge",
			Account:  activeEmail,
			Reason:   "placeholder_or_model_drop",
			Error:    fmt.Sprintf("catalog models %d->%d dropped=[%s]", prevTotal, newTotal, strings.Join(dropped, ",")),
		}, errlog.Options{})
	}
}
