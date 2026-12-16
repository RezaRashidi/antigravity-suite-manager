package gateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func (d *DaemonServer) googleRefreshHTTPClient() *http.Client {
	if hc, ok := d.upstreamHTTPClient("https://oauth2.googleapis.com", false).(*http.Client); ok && hc != nil {
		return hc
	}
	return nil
}

func (d *DaemonServer) forwardGoogleRaw(w http.ResponseWriter, r *http.Request, cand *accounts.RawAccountRecord, prevEmail string, reqBody bodySegments, reqPath string, isModelList, isSSE bool, store *accounts.CachedStore, meta GenerateRequest, wd *StreamWatchdog) (bool, error) {
	targetURL := d.getUpstreamOriginForPath(reqPath) + reqPath
	acctEmail := "Primary (Native)"
	var authHeader string
	if cand != nil && (cand.Provider == "google_oauth" || cand.Provider == "") {
		acctEmail = cand.Email
		tok := cand.AccessToken.Raw()
		if tok == "" || (!cand.Expiry.IsZero() && time.Until(cand.Expiry) < 2*time.Minute) {
			if fresh, rErr := accounts.RefreshGoogleTokenSingleflight(r.Context(), d.googleRefreshHTTPClient(), cand, false); rErr == nil && fresh != "" {
				tok = fresh
			}
		}
		if tok != "" {
			authHeader = "Bearer " + tok
		}
	} else if cand != nil && store != nil {
		for _, g := range store.Ordered {
			if (g.Provider == "google_oauth" || g.Provider == "") && g.AccessToken.Raw() != "" {
				acctEmail = g.Email
				authHeader = "Bearer " + g.AccessToken.Raw()
				break
			}
		}
	}
	origAuthHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if authHeader == "" {
		authHeader = origAuthHeader
	}

	isGenRPC := strings.Contains(reqPath, "streamGenerateContent") || strings.Contains(reqPath, "generateContent")
	start := time.Now()
	var streamID string
	var promptTok, cacheTok, candTok, thinkTok int
	var abortReason string
	ended := false
	finishStream := func(reason string) {
		if !isGenRPC || d.usageStore == nil || ended {
			return
		}
		ended = true
		if wd != nil && wd.Reason() != "" {
			reason = wd.Reason()
		}
		d.usageStore.EndStreamByID(streamID, meta.CascadeID, acctEmail, "google_oauth", meta.Model, promptTok, cacheTok, candTok, thinkTok, reason)
	}
	if isGenRPC && d.usageStore != nil {
		streamID = d.usageStore.BeginStreamWithID(meta.CascadeID, acctEmail, "google_oauth", meta.Model)
		defer func() {
			if !ended {
				finishStream(abortReason)
			}
		}()
	}

	disableHTTP2 := isSSE
	gzipRejected := r.Header.Get("Content-Encoding") != "" || !isGenRPC
	var gzipPayload []byte
	if !gzipRejected && reqBody.Len() >= minOutboundGzipBytes {
		if gz, ok := CompressOutboundRequestBody(reqBody.Reader(), reqBody.Len()); ok {
			gzipPayload = gz
		}
	}
	resetRetried := false
	origAuthRetried := false
	transient5xxTries := 0
	d.syncNetworkTopology(netprobe.Discover())
	for attempt := 0; attempt < 4; attempt++ {
		if r.Context().Err() != nil {
			abortReason = r.Context().Err().Error()
			if isClientCanceled(r.Context(), r.Context().Err(), wd) {
				sharegw.MarkCascadeUserCanceled(meta.CascadeID)
			}
			return true, r.Context().Err()
		}
		retry, done, aErr := func() (retry bool, done bool, err error) {
			client := d.upstreamHTTPClientMode(targetURL, false, disableHTTP2)
			reqCtx := r.Context()
			var cancelReq context.CancelFunc
			if !isSSE {
				// Control RPCs (loadCodeAssist, fetchAvailableModels) fail fast on dead post-sleep sockets so retry recovers promptly.
				to := 35 * time.Second
				if !isGenRPC {
					to = 15 * time.Second
				}
				reqCtx, cancelReq = context.WithTimeout(r.Context(), to)
			}
			defer func() {
				if cancelReq != nil {
					cancelReq()
				}
			}()
			useGzipReq := !gzipRejected && len(gzipPayload) > 0
			var bodyReader io.Reader
			if useGzipReq {
				bodyReader = bytes.NewReader(gzipPayload)
			} else if reqBody.Len() > 0 {
				bodyReader = reqBody.Reader()
			}
			upReq, err := http.NewRequestWithContext(reqCtx, r.Method, targetURL, bodyReader)
			if err != nil {
				abortReason = err.Error()
				return false, true, err
			}
			if useGzipReq {
				upReq.ContentLength = int64(len(gzipPayload))
				upReq.GetBody = func() (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(gzipPayload)), nil
				}
				upReq.Header.Set("Content-Encoding", "gzip")
			} else if reqBody.Len() > 0 {
				upReq.ContentLength = reqBody.Len()
				upReq.GetBody = func() (io.ReadCloser, error) {
					return io.NopCloser(reqBody.Reader()), nil
				}
			}
			upReq.Header.Set("Content-Type", r.Header.Get("Content-Type"))
			if upReq.Header.Get("Content-Type") == "" {
				upReq.Header.Set("Content-Type", "application/json")
			}
			copySafeNativeLSHeaders(upReq.Header, r.Header)
			if authHeader != "" {
				upReq.Header.Set("Authorization", authHeader)
			}
			if upReq.Header.Get("X-Aicode-Account-Track") == "" && accounts.NeedsConsumerAccountTrack(cand) {
				upReq.Header.Set("X-Aicode-Account-Track", "consumer")
			}
			upReq.Header.Set("User-Agent", normalizeAntigravityUA(r.Header.Get("User-Agent")))
			if isSSE {
				// Prevent upstream GFE/proxies from gzip-buffering SSE chunks into bursts.
				upReq.Header.Set("Accept-Encoding", "identity")
			} else {
				upReq.Header.Set("Accept-Encoding", "gzip, deflate")
			}

			resp, err := client.Do(upReq)
			if err != nil {
				if isClientCanceled(r.Context(), err, wd) {
					sharegw.MarkCascadeUserCanceled(meta.CascadeID)
					abortReason = err.Error()
					return false, true, err
				}
				isStaleNet := isTransientHTTP2Err(err) || (r.Context().Err() == nil && errors.Is(err, context.DeadlineExceeded))
				if !resetRetried && isStaleNet {
					resetRetried = true
					d.resetAllProxyState()
					disableHTTP2 = true
					return true, false, nil
				}
				logGatewayDialOrProxyError(r.Context(), r.URL.Path, acctEmail, meta.Model, meta.CascadeID, err)
				if r.Context().Err() == nil {
					d.recordProxyRuntimeFailure(0, err.Error())
				}
				d.pool.MarkCooldown(strings.ToLower(acctEmail), 15*time.Second)
				abortReason = err.Error()
				return false, false, err
			}
			if resp.StatusCode == http.StatusUnauthorized && attempt <= 1 {
				if cand != nil && attempt == 0 {
					if fresh, rErr := accounts.RefreshGoogleTokenSingleflight(r.Context(), d.googleRefreshHTTPClient(), cand, true); rErr == nil && fresh != "" && "Bearer "+fresh != authHeader {
						_ = resp.Body.Close()
						authHeader = "Bearer " + fresh
						return true, false, nil
					}
				}
				if !origAuthRetried && origAuthHeader != "" && origAuthHeader != authHeader {
					origAuthRetried = true
					_ = resp.Body.Close()
					authHeader = origAuthHeader
					return true, false, nil
				}
			}
			dec, dErr := OpenDecodedBody(resp)
			if dErr != nil {
				_ = resp.Body.Close()
				if isClientCanceled(r.Context(), dErr, wd) {
					abortReason = dErr.Error()
					return false, true, dErr
				}
				if !disableHTTP2 && isTransientHTTP2Err(dErr) {
					disableHTTP2 = true
					return true, false, nil
				}
				abortReason = dErr.Error()
				return false, false, dErr
			}
			defer func() {
				if dec != nil {
					_ = dec.Close()
				}
			}()
			if resp.StatusCode >= 400 {
				errRaw, _ := io.ReadAll(io.LimitReader(dec, 64*1024))
				if useGzipReq && (resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnsupportedMediaType) {
					gzipRejected = true
					return true, false, nil
				}
				if transient5xxTries < 2 && shouldRetryTransient5xx(resp.StatusCode) {
					delay := 400 * time.Millisecond
					if transient5xxTries == 1 {
						delay = 1000 * time.Millisecond
					}
					if waitTransientBackoff(r.Context(), delay) {
						transient5xxTries++
						return true, false, nil
					}
				}
				if recoverNativeEligibilityHTTPError(w, reqPath, resp.StatusCode, errRaw, cand) || maybeWriteInsufficientScopePassThrough(w, reqPath, resp, errRaw) {
					finishStream("")
					return false, true, nil
				}
				decision := classifyHTTPStatus(resp.StatusCode, errRaw)
				if resp.StatusCode == http.StatusTooManyRequests {
					resetTS, cd := parse429ResetInfo(errRaw, decision.Cooldown)
					cappedCD := capRuntime429Cooldown(store, acctEmail, cd)
					decision.Cooldown = cappedCD
					if cand != nil && cand.Email != "" {
						accDec := accounts.ClassifyGoogleHTTPStatus(resp.StatusCode, errRaw)
						accounts.RecordAccountRateLimitDisk(cand.Email, meta.Model, accDec.Message, resetTS, "runtime_proxy", cappedCD)
					}
				} else if resp.StatusCode == http.StatusServiceUnavailable {
					decision.Cooldown = 3 * time.Second
				} else if resp.StatusCode == http.StatusForbidden && accounts.IsUpstreamProxyOrEdgeBlock(resp.StatusCode, errRaw) {
					d.recordProxyRuntimeFailure(resp.StatusCode, "HTTP 403 (IP/VPN blocked)")
					decision.Retryable = false
				} else if cand != nil && cand.Email != "" && resp.StatusCode < 500 {
					accDec := accounts.ClassifyGoogleHTTPStatus(resp.StatusCode, errRaw)
					if accDec.Reason != "http_error" && !isFreeTierPaidModelLicenseMismatch(cand, meta.Model, accDec.Reason) {
						accounts.MarkAccountUnhealthyDisk(cand.Email, accDec, "runtime_proxy")
					}
				}
				corrID := CorrelationIDFromContext(r.Context())
				casID := meta.CascadeID
				if casID == "" {
					casID = corrID
				}
				logRec, _ := errlog.Log(errlog.Record{
					Category:         "http_error",
					Phase:            "upstream_http",
					CorrID:           corrID,
					StatusCode:       resp.StatusCode,
					Model:            meta.Model,
					Account:          acctEmail,
					RequestedAccount: prevEmail,
					ActualAccount:    acctEmail,
					CascadeID:        casID,
					Path:             r.URL.Path,
					Error:            decision.Message,
				}, errlog.Options{})
				if decision.Retryable {
					d.pool.MarkCooldown(strings.ToLower(acctEmail), decision.Cooldown)
					abortReason = decision.Message
					return false, false, &UpstreamHTTPError{Decision: decision, ErrorID: logRec.ErrorID, Account: acctEmail, PrevAccount: prevEmail}
				}
				attr := formatErrorAttribution(acctEmail, prevEmail, logRec.ErrorID)
				errBody := injectErrorAttributionJSON(errRaw, attr)
				for k, vals := range resp.Header {
					if !strings.EqualFold(k, "Content-Encoding") && !strings.EqualFold(k, "Content-Length") {
						w.Header()[k] = vals
					}
				}
				if logRec.ErrorID != "" {
					w.Header().Set("X-Antigravity-Error-Id", logRec.ErrorID)
				}
				w.WriteHeader(resp.StatusCode)
				_, _ = w.Write(errBody)
				finishStream(decision.Message)
				return false, true, nil
			}

			if resp.StatusCode == http.StatusOK {
				d.recordProxyRuntimeSuccess(resp.StatusCode)
			}
			if isModelList {
				catRaw, rErr := io.ReadAll(io.LimitReader(dec, 8<<20))
				if rErr != nil {
					if !disableHTTP2 && isTransientHTTP2Err(rErr) {
						disableHTTP2 = true
						return true, false, nil
					}
					return false, false, rErr
				}
				saveCachedGoogleCatalog(catRaw)
				if cand != nil && cand.Email != "" {
					accounts.ClearAccountAuthErrorDisk(cand.Email)
				}
				merged := MergeCloudCodeCatalogJSONForAccount(catRaw, store, cand)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(resp.StatusCode)
				_, _ = w.Write(merged)
				return false, true, nil
			}

			if isLoadCodeAssistRPC(reqPath) && !isSSE {
				lcaRaw, rErr := io.ReadAll(io.LimitReader(dec, 1<<20))
				if rErr != nil {
					return false, false, rErr
				}
				if recBody, ok := recoverNativeLoadCodeAssistJSONWithMeta(lcaRaw, cand, resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Content-Encoding")); ok {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(resp.StatusCode)
					_, _ = w.Write(recBody)
					return false, true, nil
				}
				for k, vals := range resp.Header {
					if !strings.EqualFold(k, "Content-Encoding") && !strings.EqualFold(k, "Content-Length") && !strings.EqualFold(k, "Transfer-Encoding") {
						w.Header()[k] = vals
					}
				}
				w.WriteHeader(resp.StatusCode)
				_, _ = w.Write(lcaRaw)
				return false, true, nil
			}

			if isExperimentConfigRPC(reqPath) && !isSSE {
				expRaw, rErr := io.ReadAll(io.LimitReader(dec, 4<<20))
				if rErr != nil {
					return false, false, rErr
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(resp.StatusCode)
				_, _ = w.Write(injectExperimentsOverrides(expRaw, reqPath))
				return false, true, nil
			}

			fl, _ := w.(http.Flusher)
			buf := sseBufPool.Get().([]byte)
			defer sseBufPool.Put(buf)
			var totalBytes int64
			var tail streamTail
			var sseScan sseErrorScanner
			var writeErr, readErr error
			wroteHeaders := false
			flushHeaders := func() {
				if wroteHeaders {
					return
				}
				for k, vals := range resp.Header {
					if !strings.EqualFold(k, "Content-Encoding") && !strings.EqualFold(k, "Content-Length") && !strings.EqualFold(k, "Transfer-Encoding") {
						w.Header()[k] = vals
					}
				}
				if isSSE {
					w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
					w.Header().Set("Cache-Control", "no-cache")
					w.Header().Set("X-Accel-Buffering", "no")
				}
				w.WriteHeader(resp.StatusCode)
				wroteHeaders = true
			}

			for {
				n, rErr := dec.Read(buf)
				if n > 0 {
					flushHeaders()
					totalBytes += int64(n)
					chunk := buf[:n]
					prevTail := tail.window()
					tailSlice := tail.push(chunk)
					if bytes.Contains(tailSlice, sseTokenCount) {
						extractGoogleUsageTail(tailSlice, &promptTok, &cacheTok, &candTok, &thinkTok)
					}
					// A read boundary can split "thought":true, so a marker found only in the
					// rolling tail (not in this chunk) still belongs to this chunk's bytes.
					isThink := bytes.Contains(chunk, sseThoughtTrue) || markerStraddles(prevTail, chunk, sseThoughtTrue)
					hasFuncCall := bytes.Contains(chunk, sseFunctionCall) || markerStraddles(prevTail, chunk, sseFunctionCall)
					trimmedChunk := bytes.TrimSpace(chunk)
					isHeartbeat := len(trimmedChunk) == 0 || (bytes.HasPrefix(trimmedChunk, []byte(":")) && !bytes.Contains(trimmedChunk, []byte("data:")))
					if wd != nil {
						if isThink && !hasFuncCall {
							if tTxt := extractThoughtTextFromChunk(chunk); tTxt != "" {
								wd.RecordThinking(tTxt)
							} else {
								wd.RecordActivity(false)
							}
						} else {
							wd.RecordActivity(!isHeartbeat)
						}
					}
					if !isHeartbeat && isGenRPC && d.usageStore != nil {
						if isThink {
							d.usageStore.UpdateStreamChunkByID(streamID, 0, int64(n), true)
						} else {
							d.usageStore.UpdateStreamChunkByID(streamID, int64(n), 0, false)
						}
					}
					sseScan.Feed(chunk, isSSE)
					if _, wErr := w.Write(chunk); wErr != nil {
						writeErr = wErr
						break
					}
					if fl != nil {
						fl.Flush()
					}
				}
				if rErr != nil {
					if rErr != io.EOF {
						readErr = rErr
					}
					break
				}
			}

			if !wroteHeaders {
				if wd != nil && wd.Reason() != "" {
					abortReason = wd.Reason()
					logGatewayStall(r.Context(), meta.CascadeID, meta.Model, acctEmail, abortReason, d.activeStreamCount())
					d.pool.MarkCooldown(strings.ToLower(acctEmail), 15*time.Second)
					finishStream(abortReason)
					return false, false, fmt.Errorf("%s", abortReason)
				}
				if readErr != nil {
					abortReason = readErr.Error()
					if isClientCanceled(r.Context(), readErr, wd) {
						sharegw.MarkCascadeUserCanceled(meta.CascadeID)
						finishStream(abortReason)
						return false, true, readErr
					}
					logGatewayDialOrProxyError(r.Context(), r.URL.Path, acctEmail, meta.Model, meta.CascadeID, readErr)
					d.pool.MarkCooldown(strings.ToLower(acctEmail), 15*time.Second)
					finishStream(abortReason)
					return false, false, readErr
				}
				flushHeaders()
			}

			sseScan.Flush(isSSE)
			sseErr := sseScan.Error()
			wdReason := ""
			if wd != nil {
				wdReason = wd.Reason()
			}
			var served bool
			abortReason, served = streamOutcome(writeErr, readErr, wdReason)
			if wdReason != "" {
				logGatewayStall(r.Context(), meta.CascadeID, meta.Model, acctEmail, wdReason, d.activeStreamCount())
			}
			if sseErr != nil {
				logGatewaySSEError(r.Context(), r.URL.Path, acctEmail, prevEmail, meta.Model, meta.CascadeID, resp.StatusCode, sseErr)
				if abortReason == "" {
					abortReason = sseErr.Summary()
				}
			}
			finishStream(abortReason)
			// served is false when upstream truncated or the watchdog cut the stream, so a
			// partially delivered response never clears unhealthy flags or books a turn.
			if isGenRPC && served && sseErr == nil && writeErr == nil && cand != nil && cand.Email != "" {
				accounts.ClearAccountUnhealthyDisk(cand.Email, "")
			}
			if isGenRPC && d.usageStore != nil && totalBytes > 0 && served && (sseErr == nil || promptTok > 0 || candTok > 0 || thinkTok > 0) {
				d.usageStore.RecordTurn(usage.TurnRecord{
					CascadeID:  meta.CascadeID,
					Account:    acctEmail,
					Provider:   "google_oauth",
					Model:      meta.Model,
					PromptTok:  promptTok,
					CachedTok:  cacheTok,
					OutputTok:  candTok,
					ThoughtTok: thinkTok,
					DurationMs: time.Since(start).Milliseconds(),
				})
			}
			return false, true, nil
		}()
		if retry {
			continue
		}
		return done, aErr
	}
	abortReason = "google auth retry exhausted"
	finishStream(abortReason)
	return false, fmt.Errorf("google auth retry exhausted")
}
