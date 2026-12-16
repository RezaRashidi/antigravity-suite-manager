package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

type clientReqCtxKey struct{}

func withClientRequestCtx(ctx, clientCtx context.Context) context.Context {
	return context.WithValue(ctx, clientReqCtxKey{}, clientCtx)
}

func clientRequestCtx(ctx context.Context) context.Context {
	if ctx == nil {
		return nil
	}
	if c, ok := ctx.Value(clientReqCtxKey{}).(context.Context); ok {
		return c
	}
	return nil
}

// isClientCanceled distinguishes user/client request cancellation from internal Stall Watchdog aborts.
func isClientCanceled(ctx context.Context, err error, wd *StreamWatchdog) bool {
	if wd != nil && wd.Reason() != "" {
		return false
	}
	if cCtx := clientRequestCtx(ctx); cCtx != nil && cCtx.Err() != nil {
		return true
	}
	return errors.Is(err, context.Canceled) && ctx != nil && ctx.Err() != nil
}

const (
	defaultCloudCodeOrigin = "https://daily-cloudcode-pa.googleapis.com"
	defaultAiCodeOrigin    = "https://aicode.googleapis.com"
)

var (
	sseBufPool = sync.Pool{New: func() any { return make([]byte, 32*1024) }}
	reGemUsage = regexp.MustCompile(`"(promptTokenCount|cachedContentTokenCount|candidatesTokenCount|thoughtsTokenCount)"\s*:\s*(\d+)`)
)

func isAiCodeRPC(reqPath string) bool {
	p := strings.SplitN(reqPath, "?", 2)[0]
	return strings.Contains(p, ":fetchConfig") || strings.Contains(p, "/FetchConfig") ||
		strings.Contains(p, ":fetchDefaultConfig") ||
		strings.Contains(p, ":fetchLicenses") || strings.HasPrefix(p, "/v1alpha")
}

func isCloudCodeGenRPC(reqPath string) bool {
	p := strings.SplitN(reqPath, "?", 2)[0]
	return strings.Contains(p, "streamGenerateContent") ||
		strings.Contains(p, "generateContent") ||
		strings.Contains(p, "streamGenerateChat") ||
		strings.Contains(p, "generateChat") ||
		strings.Contains(p, "internalAtomicAgenticChat") ||
		strings.Contains(p, "completeCode") ||
		strings.Contains(p, "tabChat")
}

func (d *DaemonServer) getUpstreamOriginForPath(reqPath string) string {
	if d.upstreamOrigin != "" {
		return strings.TrimRight(d.upstreamOrigin, "/")
	}
	if isAiCodeRPC(reqPath) || isAiCodeGRPCPath(reqPath) {
		return defaultAiCodeOrigin
	}
	return defaultCloudCodeOrigin
}

func (d *DaemonServer) getUpstreamOrigin() string {
	return d.getUpstreamOriginForPath("")
}

func (d *DaemonServer) upstreamHTTPClient(baseURL string, allowUnauth bool) HTTPDoer {
	return d.upstreamHTTPClientMode(baseURL, allowUnauth, false)
}

func (d *DaemonServer) upstreamHTTPClientMode(_ string, allowUnauth, disableHTTP2 bool) HTTPDoer {
	if d.upstreamClient != nil {
		return d.upstreamClient
	}
	opts := readActiveProxyClientOptions(allowUnauth)
	opts.DisableHTTP2 = disableHTTP2
	key := fmt.Sprintf("%s|%v|%v|%v", opts.ProxyURL, opts.AutoProxy, allowUnauth, disableHTTP2)
	d.httpMu.Lock()
	defer d.httpMu.Unlock()
	if d.cachedClients != nil {
		if c, ok := d.cachedClients[key]; ok {
			return c
		}
	}
	cli, err := egress.NewHTTPClientWithOptions(opts)
	if err != nil {
		cli = &http.Client{}
	}
	if d.cachedClients == nil {
		d.cachedClients = map[string]HTTPDoer{}
	}
	if len(d.cachedClients) >= 16 {
		for k, old := range d.cachedClients {
			if hc, ok := old.(*http.Client); ok {
				hc.CloseIdleConnections()
			}
			delete(d.cachedClients, k)
		}
	}
	d.cachedClients[key] = cli
	return cli
}

func (d *DaemonServer) handleCloudCodeRPC(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<20)
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		if isMaxBytesError(err) {
			writeJSONDaemon(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request body too large"})
			return
		}
		writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": "failed to read request body"})
		return
	}

	reqPath := r.URL.RequestURI()
	isModelList := strings.Contains(r.URL.Path, "fetchAvailableModels")
	isGen := isCloudCodeGenRPC(r.URL.Path)
	isSSE := strings.Contains(r.URL.Path, "streamGenerateContent") || strings.Contains(r.URL.Path, "streamGenerateChat") || strings.Contains(r.URL.RawQuery, "alt=sse")
	store := accounts.GetCachedStore()

	env := parseCloudCodeEnvelopeFast(r, rawBody, store)
	reqMeta := env.meta

	if env.hasChatSlash {
		var slashBody map[string]any
		if json.Unmarshal(rawBody, &slashBody) == nil {
			if d.tryInterceptInChatCommand(w, r, slashBody, reqMeta.CascadeID, store) {
				return
			}
		}
	}

	clientTarget := "app"
	ua := strings.ToLower(r.Header.Get("User-Agent") + " " + r.Header.Get("X-Antigravity-Client"))
	if strings.Contains(ua, "ide") || strings.Contains(ua, "agy/") || strings.Contains(ua, "jetbrains") {
		clientTarget = "ide"
	}
	primaryRec, primaryEmail := store.ResolveAccountForCascade(reqMeta.CascadeID, clientTarget)
	isBgUtility := isUtilityBackgroundRequest(r, reqMeta)
	primaryRec, subModelOverride := resolveSubagentOrBackgroundRoute(r, store, reqMeta, primaryRec)
	if subModelOverride != "" {
		reqMeta.Model = subModelOverride
	}
	distributed := false
	persistDistBinding := false
	if isGen && !isBgUtility && subModelOverride == "" {
		primaryRec, distributed, persistDistBinding = d.resolveDistributedPrimary(store, reqMeta.Model, reqMeta.CascadeID, primaryRec)
	}
	if primaryRec != nil && primaryRec.Email != "" {
		primaryEmail = primaryRec.Email
	}
	if handleEligibilitySyntheticRPC(w, reqPath, primaryRec) {
		return
	}
	if reqMeta.CascadeID != "" && primaryEmail != "" && isGen && !isBgUtility && (!distributed || persistDistBinding) {
		_ = accounts.SetChatBinding(reqMeta.CascadeID, primaryEmail, reqMeta.Model)
	}

	clientCtx := r.Context()
	streamCtx, streamCancel := context.WithCancel(clientCtx)
	defer streamCancel()
	var wd *StreamWatchdog
	if isGen {
		var streamRegID string
		if reqMeta.CascadeID != "" {
			streamRegID = d.registerActiveStream(reqMeta.CascadeID, streamCancel)
			defer d.unregisterActiveStream(streamRegID, reqMeta.CascadeID)
		}
		wd = startStreamWatchdogForActive(streamCtx, streamCancel, d.activeStreamCount())
		defer wd.Stop()
	}
	r = r.WithContext(withClientRequestCtx(streamCtx, clientCtx))

	candidates := d.orderedAccountCandidatesForModel(store, primaryRec, reqMeta.Model)
	if len(candidates) == 0 {
		candBody := rewriteCloudCodeRequestBodyFast(rawBody, &env, nil, store, subModelOverride, isGen)
		done, gErr := d.forwardGoogleRaw(w, r, nil, primaryEmail, candBody, reqPath, isModelList, isSSE, store, reqMeta, wd)
		if !done {
			msg := "all upstream candidates exhausted"
			if gErr != nil {
				msg = gErr.Error()
			}
			d.writeAttributedGatewayError(w, http.StatusBadGateway, msg, primaryEmail, "", "", reqMeta.Model, reqMeta.CascadeID, r.URL.Path)
		}
		return
	}

	var parsedFullReq *GenerateRequest
	ensureFullReq := func() GenerateRequest {
		if parsedFullReq != nil {
			return *parsedFullReq
		}
		var fullBody map[string]any
		_ = json.Unmarshal(rawBody, &fullBody)
		full := parseCloudCodeRequest(r, fullBody)
		if full.CascadeID == "" {
			full.CascadeID = reqMeta.CascadeID
		}
		if subModelOverride != "" {
			full.Model = subModelOverride
		}
		parsedFullReq = &full
		return full
	}

	var lastErr error
	var primaryErr error
	lastEmail := primaryEmail
	primaryTierRank := inferAccountTierRank(primaryRec)
	for i, cand := range candidates {
		if i >= 12 || isClientCanceled(r.Context(), nil, wd) {
			break
		}
		acctRef := rawRecordToAccountRef(cand)
		lastEmail = acctRef.Email
		if acctRef.Provider != "google_oauth" && isGen {
			candReq := ensureFullReq()
			resolvedMod, resolvedEff := ResolveRequestedModelForAccountWithStore(candReq.Model, cand, store)
			if resolvedMod != "" {
				candReq.Model = resolvedMod
			}
			if resolvedEff != "" && candReq.ReasoningEffort == "" {
				candReq.ReasoningEffort = resolvedEff
			}
			if (acctRef.Provider == "codex" || acctRef.Provider == "codex_oauth") && cand != nil && (cand.AccessToken.Raw() == "" || (!cand.Expiry.IsZero() && time.Until(cand.Expiry) < 2*time.Minute)) {
				if fresh, rErr := accounts.RefreshCodexToken(r.Context(), nil, cand); rErr == nil && fresh != "" {
					acctRef.AccessToken = fresh
				}
			}
			wrote, aErr := d.executeAdapterAsCloudCode(w, r, acctRef, candReq, isSSE, wd)
			if aErr != nil {
				if isClientCanceled(r.Context(), aErr, wd) {
					sharegw.MarkCascadeUserCanceled(candReq.CascadeID)
					return
				}
				lastErr = aErr
				if i == 0 {
					primaryErr = aErr
				}
				if wrote {
					return
				}
				var upErr *UpstreamHTTPError
				if errors.As(aErr, &upErr) && upErr.Decision.Retryable {
					d.pool.MarkCooldown(acctRef.ID, upErr.Decision.Cooldown)
					continue
				}
				d.writeAttributedGatewayError(w, http.StatusBadGateway, aErr.Error(), acctRef.Email, primaryEmail, "", candReq.Model, candReq.CascadeID, r.URL.Path)
				return
			}
			if i > 0 && !strings.EqualFold(primaryEmail, acctRef.Email) {
				rebind := shouldRebindTierSafe(primaryErr, primaryTierRank, acctRef.TierRank)
				if !isBgUtility && candReq.CascadeID != "" && rebind {
					_ = accounts.SetChatBinding(candReq.CascadeID, acctRef.Email, candReq.Model)
				}
				logGatewayRoutingDecision(r.Context(), candReq.CascadeID, candReq.Model, primaryEmail, acctRef.Email, i+1, rebind, primaryTierRank, acctRef.TierRank)
				d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: primaryEmail, ToAccount: acctRef.Email, Reason: "upstream_failover", Model: candReq.Model, CascadeID: candReq.CascadeID})
			}
			return
		}
		if acctRef.Provider != "google_oauth" && isModelList {
			cachedGoogle := loadCachedGoogleCatalog()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(MergeCloudCodeCatalogJSONForAccount(cachedGoogle, store, cand))
			return
		}
		candReq := reqMeta
		resolvedMod, resolvedEff := ResolveRequestedModelForAccountWithStore(candReq.Model, cand, store)
		if resolvedMod != "" {
			candReq.Model = resolvedMod
		}
		if resolvedEff != "" && candReq.ReasoningEffort == "" {
			candReq.ReasoningEffort = resolvedEff
		}
		candBody := rewriteCloudCodeRequestBodyFast(rawBody, &env, cand, store, subModelOverride, isGen)
		done, gErr := d.forwardGoogleRaw(w, r, cand, primaryEmail, candBody, reqPath, isModelList, isSSE, store, candReq, wd)
		if isClientCanceled(r.Context(), gErr, wd) {
			sharegw.MarkCascadeUserCanceled(candReq.CascadeID)
			return
		}
		if done {
			if i > 0 && isGen && gErr == nil && !strings.EqualFold(primaryEmail, acctRef.Email) {
				rebind := shouldRebindTierSafe(primaryErr, primaryTierRank, acctRef.TierRank)
				if !isBgUtility && candReq.CascadeID != "" && rebind && (!distributed || persistDistBinding) {
					_ = accounts.SetChatBinding(candReq.CascadeID, acctRef.Email, candReq.Model)
				}
				logGatewayRoutingDecision(r.Context(), candReq.CascadeID, candReq.Model, primaryEmail, acctRef.Email, i+1, rebind, primaryTierRank, acctRef.TierRank)
				d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: primaryEmail, ToAccount: acctRef.Email, Reason: "upstream_failover", Model: candReq.Model, CascadeID: candReq.CascadeID})
			}
			return
		}
		lastErr = gErr
		if i == 0 {
			primaryErr = gErr
		}
	}
	if lastErr != nil {
		if isModelList {
			if cachedGoogle := loadCachedGoogleCatalog(); len(cachedGoogle) > 20 {
				var fallbackAcct *accounts.RawAccountRecord
				if len(candidates) > 0 {
					fallbackAcct = candidates[0]
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("X-Agy-Catalog-Fallback", "cache")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(MergeCloudCodeCatalogJSONForAccount(cachedGoogle, store, fallbackAcct))
				return
			}
		}
		var errID, errAcc, errPrev string
		errAcc = lastEmail
		errPrev = primaryEmail
		var upErr *UpstreamHTTPError
		if errors.As(lastErr, &upErr) {
			errID = upErr.ErrorID
			if upErr.Account != "" {
				errAcc = upErr.Account
			}
			if upErr.PrevAccount != "" {
				errPrev = upErr.PrevAccount
			}
		}
		d.writeAttributedGatewayError(w, http.StatusBadGateway, lastErr.Error(), errAcc, errPrev, errID, reqMeta.Model, reqMeta.CascadeID, r.URL.Path)
		return
	}
	d.writeAttributedGatewayError(w, http.StatusServiceUnavailable, "all upstream candidates exhausted", lastEmail, primaryEmail, "", reqMeta.Model, reqMeta.CascadeID, r.URL.Path)
}

func (d *DaemonServer) orderedAccountCandidates(store *accounts.CachedStore, primary *accounts.RawAccountRecord) []*accounts.RawAccountRecord {
	return d.orderedAccountCandidatesForModel(store, primary, "")
}

func (d *DaemonServer) orderedAccountCandidatesForModel(store *accounts.CachedStore, primary *accounts.RawAccountRecord, model string) []*accounts.RawAccountRecord {
	if store == nil {
		return nil
	}
	if primary == nil && len(store.Ordered) > 0 {
		primary = store.Ordered[0]
	}
	if primary == nil {
		return nil
	}
	manual := strings.EqualFold(store.Policy.FailoverPolicy, "manual")
	if manual {
		return []*accounts.RawAccountRecord{primary}
	}

	snapByID := make(map[string]accounts.Account, len(store.Snapshot.Accounts))
	for _, a := range store.Snapshot.Accounts {
		snapByID[strings.ToLower(a.Email)] = a
	}

	var poolRefs []AccountRef
	byID := map[string]*accounts.RawAccountRecord{}
	for _, rec := range store.Ordered {
		if rec == nil {
			continue
		}
		isPrimary := strings.EqualFold(rec.Email, primary.Email)
		if !isPrimary {
			if acc, ok := snapByID[strings.ToLower(rec.Email)]; ok && !accounts.IsAccountEligible(acc) {
				continue
			}
			// Never route a Paid-only model to an account whose discovered catalog lacks it.
			if (rec.Provider == "" || rec.Provider == "google_oauth") && !accountSupportsModel(rec, model) {
				continue
			}
		}
		ref := rawRecordToAccountRef(rec)
		if acc, ok := snapByID[strings.ToLower(rec.Email)]; ok {
			ref.SwitchScore = accounts.ScoreAccountForModel(acc, model)
		}
		poolRefs = append(poolRefs, ref)
		byID[ref.ID] = rec
	}
	d.pool.SetPolicy(FailoverPolicy{
		AllowPaidKeyFailover: store.Policy.AllowPaidKeyFailover,
		Manual:               false,
	})
	primaryRef := rawRecordToAccountRef(primary)
	if pAcc, ok := snapByID[strings.ToLower(primary.Email)]; ok {
		primaryRef.SwitchScore = accounts.ScoreAccountForModel(pAcc, model)
	}
	orderedRefs := d.pool.OrderedCandidates(primaryRef, poolRefs)
	out := make([]*accounts.RawAccountRecord, 0, len(orderedRefs))
	var demotedPrimary *accounts.RawAccountRecord
	primaryEligible := true
	if pAcc, ok := snapByID[strings.ToLower(primary.Email)]; ok {
		primaryEligible = accounts.IsAccountEligible(pAcc)
	}
	for _, r := range orderedRefs {
		if rec, ok := byID[r.ID]; ok {
			if !primaryEligible && strings.EqualFold(rec.Email, primary.Email) && len(orderedRefs) > 1 {
				demotedPrimary = rec
				continue
			}
			out = append(out, rec)
		}
	}
	if demotedPrimary != nil {
		out = append(out, demotedPrimary)
	}
	return out
}

func shouldRebindAfterFailover(primaryErr error) bool {
	if errors.Is(primaryErr, context.Canceled) || errors.Is(primaryErr, context.DeadlineExceeded) {
		return false
	}
	var upErr *UpstreamHTTPError
	if errors.As(primaryErr, &upErr) && (upErr.Decision.StatusCode >= 500 || upErr.Decision.StatusCode == http.StatusRequestTimeout) {
		return false
	}
	return true
}

// shouldRebindTierSafe keeps Paid chats anchored to Paid accounts on transient failovers to Free accounts.
func shouldRebindTierSafe(primaryErr error, fromTierRank, toTierRank int) bool {
	if !shouldRebindAfterFailover(primaryErr) {
		return false
	}
	if fromTierRank >= 2 && toTierRank < 2 {
		return false
	}
	return true
}

func inferAccountTierRank(rec *accounts.RawAccountRecord) int {
	if rec == nil || rec.RawDoc == nil {
		return 1
	}
	t1, _ := rec.RawDoc["tier_id"].(string)
	t2, _ := rec.RawDoc["tier_type"].(string)
	t3, _ := rec.RawDoc["tier"].(string)
	combo := strings.ToLower(t1 + " " + t2 + " " + t3)
	switch {
	case strings.Contains(combo, "ultra"):
		return 3
	case strings.Contains(combo, "pro") || strings.Contains(combo, "plus") || strings.Contains(combo, "paid"):
		return 2
	case strings.Contains(combo, "free") || strings.Contains(combo, "starter"):
		return 0
	default:
		return 1
	}
}

func shouldRetryTransient5xx(status int) bool {
	return status == http.StatusServiceUnavailable || status == http.StatusBadGateway || status == http.StatusGatewayTimeout
}

func waitTransientBackoff(ctx context.Context, d time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}
