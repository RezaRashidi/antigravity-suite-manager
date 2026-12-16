package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

var (
	re429QuotaReset = regexp.MustCompile(`"(?:quotaResetTimeStamp|resetTime)"\s*:\s*"([^"]+)"`)
	re429RetryDelay = regexp.MustCompile(`"retryDelay"\s*:\s*"([^"]+)"`)
	reGeminiPathMod = regexp.MustCompile(`/models/([^/:]+)`)
)

func rewriteCloudCodeRequestBody(rawBody []byte, bodyObj map[string]any, cand *accounts.RawAccountRecord, store *accounts.CachedStore, modelOverride string, isGen bool) []byte {
	if len(rawBody) == 0 || bodyObj == nil {
		return rawBody
	}
	targetProj := ""
	if cand != nil {
		targetProj = strings.TrimSpace(cand.CloudAICompanionProj)
	}
	otherProjs := map[string]bool{}
	if store != nil && targetProj != "" {
		for _, rec := range store.Ordered {
			if rec == nil {
				continue
			}
			p := strings.TrimSpace(rec.CloudAICompanionProj)
			if p != "" && p != targetProj {
				otherProjs[p] = true
			}
		}
	}
	shouldRewriteProj := func(cur string) bool {
		c := strings.TrimSpace(cur)
		return c == "" || c == "default" || c == "aicode-consumers" || otherProjs[c]
	}

	var clone map[string]any
	ensureClone := func() map[string]any {
		if clone != nil {
			return clone
		}
		if json.Unmarshal(rawBody, &clone) != nil || clone == nil {
			clone = map[string]any{}
		}
		return clone
	}
	changed := false

	if targetProj != "" {
		if curProj, hasProj := bodyObj["project"].(string); hasProj {
			if curProj != targetProj && shouldRewriteProj(curProj) {
				ensureClone()["project"] = targetProj
				changed = true
			}
		} else if isGen {
			ensureClone()["project"] = targetProj
			changed = true
		}
		if curCC, hasCC := bodyObj["cloudaicompanionProject"].(string); hasCC {
			if curCC != targetProj && shouldRewriteProj(curCC) {
				ensureClone()["cloudaicompanionProject"] = targetProj
				changed = true
			}
		}
		if inner, ok := bodyObj["request"].(map[string]any); ok {
			if curProj, hasProj := inner["project"].(string); hasProj && curProj != targetProj && shouldRewriteProj(curProj) {
				if reqMap, okR := ensureClone()["request"].(map[string]any); okR {
					reqMap["project"] = targetProj
					changed = true
				}
			}
			if curCC, hasCC := inner["cloudaicompanionProject"].(string); hasCC && curCC != targetProj && shouldRewriteProj(curCC) {
				if reqMap, okR := ensureClone()["request"].(map[string]any); okR {
					reqMap["cloudaicompanionProject"] = targetProj
					changed = true
				}
			}
		}
	}

	if mo := strings.TrimSpace(modelOverride); mo != "" {
		curMod, _ := bodyObj["model"].(string)
		cleanCur := strings.TrimPrefix(strings.TrimSpace(curMod), "models/")
		cleanMo := strings.TrimPrefix(mo, "models/")
		if cleanCur != cleanMo {
			nextMod := cleanMo
			if strings.HasPrefix(strings.TrimSpace(curMod), "models/") {
				nextMod = "models/" + cleanMo
			}
			ensureClone()["model"] = nextMod
			changed = true
		}
	}

	if !changed {
		return rawBody
	}
	out, err := json.Marshal(clone)
	if err != nil {
		return rawBody
	}
	return out
}

func parse429ResetInfo(body []byte, fallback time.Duration) (string, time.Duration) {
	if fallback <= 0 {
		fallback = 60 * time.Second
	}
	var resetTS string
	var delayStr string

	if m := re429QuotaReset.FindSubmatch(body); len(m) == 2 {
		resetTS = strings.TrimSpace(string(m[1]))
	}
	if m := re429RetryDelay.FindSubmatch(body); len(m) == 2 {
		delayStr = strings.TrimSpace(string(m[1]))
	}

	now := time.Now()
	if resetTS != "" {
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
			if t, err := time.Parse(layout, resetTS); err == nil {
				if t.After(now) {
					d := t.Sub(now)
					if d < time.Second {
						d = time.Second
					}
					return resetTS, d
				}
				break
			}
		}
	}
	if delayStr != "" {
		if d, err := time.ParseDuration(delayStr); err == nil && d > 0 {
			if resetTS == "" {
				resetTS = now.Add(d).UTC().Format(time.RFC3339)
			}
			return resetTS, d
		}
	}
	return resetTS, fallback
}

func formatErrorAttribution(acctEmail, prevEmail, errID string) string {
	var parts []string
	if strings.TrimSpace(acctEmail) != "" {
		parts = append(parts, "Account: "+strings.TrimSpace(acctEmail))
	}
	if strings.TrimSpace(prevEmail) != "" && !strings.EqualFold(strings.TrimSpace(prevEmail), strings.TrimSpace(acctEmail)) {
		parts = append(parts, "Failover from: "+strings.TrimSpace(prevEmail))
	}
	if strings.TrimSpace(errID) != "" {
		parts = append(parts, "Error ID: "+strings.TrimSpace(errID))
	}
	if len(parts) == 0 {
		return ""
	}
	return "[" + strings.Join(parts, " • ") + "]"
}

func injectErrorAttributionJSON(errRaw []byte, attr string) []byte {
	if attr == "" {
		return errRaw
	}
	var doc map[string]any
	if json.Unmarshal(errRaw, &doc) == nil && doc != nil {
		if errObj, ok := doc["error"].(map[string]any); ok {
			if msg, _ := errObj["message"].(string); msg != "" {
				errObj["message"] = msg + " " + attr
			} else {
				errObj["message"] = attr
			}
			if b, err := json.Marshal(doc); err == nil {
				return b
			}
		} else if errStr, ok := doc["error"].(string); ok {
			doc["error"] = errStr + " " + attr
			if b, err := json.Marshal(doc); err == nil {
				return b
			}
		} else if msg, ok := doc["message"].(string); ok {
			doc["message"] = msg + " " + attr
			if b, err := json.Marshal(doc); err == nil {
				return b
			}
		}
		doc["attribution"] = attr
		if b, err := json.Marshal(doc); err == nil {
			return b
		}
	}
	return append(append([]byte{}, errRaw...), []byte(" "+attr)...)
}

func (d *DaemonServer) writeAttributedGatewayError(w http.ResponseWriter, status int, msg, acctEmail, prevEmail, errID, model, cascadeID, reqPath string) {
	corrID := strings.TrimSpace(w.Header().Get("X-Antigravity-Corr-Id"))
	if cascadeID == "" && corrID != "" {
		cascadeID = corrID
	}
	if errID == "" {
		rec, _ := errlog.Log(errlog.Record{
			Category:         "gateway_error",
			Phase:            "gateway",
			CorrID:           corrID,
			StatusCode:       status,
			Model:            model,
			Account:          acctEmail,
			RequestedAccount: prevEmail,
			ActualAccount:    acctEmail,
			CascadeID:        cascadeID,
			Path:             reqPath,
			Error:            msg,
		}, errlog.Options{})
		errID = rec.ErrorID
	}
	attr := formatErrorAttribution(acctEmail, prevEmail, errID)
	fullMsg := redact.Text(msg)
	if attr != "" && !strings.Contains(fullMsg, attr) {
		fullMsg = strings.TrimSpace(fullMsg + " " + attr)
	}
	if errID != "" {
		w.Header().Set("X-Antigravity-Error-Id", errID)
	}
	writeJSONDaemon(w, status, map[string]any{
		"error": map[string]any{
			"code":    status,
			"message": fullMsg,
			"errorId": errID,
		},
	})
}

func buildGeminiNativeEnvelope(c StreamChunk) map[string]any {
	env := buildCloudCodeSSEEnvelope(c)
	if env == nil {
		return nil
	}
	if inner, ok := env["response"].(map[string]any); ok {
		return inner
	}
	return env
}

func (d *DaemonServer) handleGeminiNative(w http.ResponseWriter, r *http.Request) {
	stripped := strings.TrimPrefix(r.URL.Path, "/gemini-native")
	if !strings.HasPrefix(stripped, "/") {
		stripped = "/" + stripped
	}
	var urlModel string
	if m := reGeminiPathMod.FindStringSubmatch(stripped); len(m) == 2 {
		urlModel = strings.TrimSpace(m[1])
	}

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

	store := accounts.GetCachedStore()
	env := parseCloudCodeEnvelopeFast(r, rawBody, store)
	reqMeta := env.meta
	if urlModel != "" {
		reqMeta.Model = urlModel
	}
	if len(rawBody) > 0 {
		if env.hasInner {
			if innerSlice, ok := env.top.slice(rawBody, "request"); ok {
				reqMeta.RawNativeBody = innerSlice
			}
		}
		if len(reqMeta.RawNativeBody) == 0 {
			reqMeta.RawNativeBody = rawBody
		}
	}

	apiKey := strings.TrimSpace(r.Header.Get("x-goog-api-key"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(r.URL.Query().Get("key"))
	}
	var acctRef AccountRef
	var backups []AccountRef
	if store != nil {
		rec, _ := store.ResolveAccountForCascade(reqMeta.CascadeID, "app")
		if rec != nil && rec.Provider == "gemini_api_key" {
			acctRef = rawRecordToAccountRef(rec)
		} else {
			for _, candidate := range store.Ordered {
				if candidate != nil && candidate.Provider == "gemini_api_key" {
					acctRef = rawRecordToAccountRef(candidate)
					break
				}
			}
		}
		for _, candidate := range store.Ordered {
			if candidate != nil && candidate.Provider == "gemini_api_key" {
				backups = append(backups, rawRecordToAccountRef(candidate))
			}
		}
	}
	if apiKey != "" && acctRef.APIKey == "" {
		acctRef.ID = "gemini-native"
		acctRef.Email = "gemini-native"
		acctRef.Provider = "gemini_api_key"
		acctRef.APIKey = apiKey
	} else if apiKey != "" && acctRef.Provider == "gemini_api_key" && !strings.HasPrefix(apiKey, "ya29.") {
		acctRef.APIKey = apiKey
	}
	if acctRef.Provider == "" {
		acctRef.ID = "gemini-native"
		acctRef.Provider = "gemini_api_key"
	}
	if d.upstreamOrigin != "" && acctRef.BaseURL == "" {
		acctRef.BaseURL = strings.TrimRight(d.upstreamOrigin, "/")
	}

	if r.Method == http.MethodGet && strings.HasSuffix(strings.TrimRight(stripped, "/"), "/models") {
		adapter, ok := d.pool.AdapterFor("gemini_api_key")
		if !ok {
			adapter = &GeminiBYOKAdapter{Client: d.upstreamHTTPClient("", acctRef.AllowUnauth)}
		}
		specs, fErr := adapter.FetchCatalog(r.Context(), acctRef)
		if fErr != nil {
			writeJSONDaemon(w, http.StatusBadGateway, map[string]any{"error": map[string]any{"code": 502, "message": fErr.Error()}})
			return
		}
		mods := make([]map[string]any, 0, len(specs))
		for _, s := range specs {
			mods = append(mods, map[string]any{"name": "models/" + s.ID, "displayName": s.DisplayName, "inputTokenLimit": s.ContextWindow, "outputTokenLimit": s.MaxOutput})
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"models": mods})
		return
	}

	isSSE := strings.Contains(stripped, "streamGenerateContent") || strings.Contains(r.URL.RawQuery, "alt=sse")
	fl, _ := w.(http.Flusher)
	wroteHeaders := false
	var aggText, aggThink strings.Builder
	var aggCalls []ContentPart
	var aggFinish string

	_, stats, sErr := d.pool.ExecuteStream(r.Context(), acctRef, backups, reqMeta, func(c StreamChunk) error {
		if !isSSE {
			if c.Thinking != "" {
				aggThink.WriteString(c.Thinking)
			}
			if c.Text != "" {
				aggText.WriteString(c.Text)
			}
			if len(c.ToolCalls) > 0 {
				aggCalls = append(aggCalls, c.ToolCalls...)
			}
			if c.FinishReason != "" {
				aggFinish = c.FinishReason
			}
			return nil
		}
		payload := buildGeminiNativeEnvelope(c)
		if payload != nil {
			if !wroteHeaders {
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				w.Header().Set("Cache-Control", "no-cache")
				w.Header().Set("X-Accel-Buffering", "no")
				w.WriteHeader(http.StatusOK)
				wroteHeaders = true
			}
			raw, _ := json.Marshal(payload)
			_, _ = w.Write([]byte("data: "))
			_, _ = w.Write(raw)
			_, _ = w.Write([]byte("\n\n"))
			if fl != nil {
				fl.Flush()
			}
		}
		return nil
	})
	if sErr != nil && !wroteHeaders {
		d.writeAttributedGatewayError(w, http.StatusBadGateway, sErr.Error(), acctRef.Email, "", "", reqMeta.Model, reqMeta.CascadeID, r.URL.Path)
		return
	}
	if isSSE && sErr == nil {
		if !wroteHeaders {
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)
		}
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
		if fl != nil {
			fl.Flush()
		}
		return
	}
	if !isSSE && sErr == nil {
		if aggFinish == "" {
			aggFinish = "STOP"
		}
		finalEnv := buildGeminiNativeEnvelope(StreamChunk{
			Thinking: aggThink.String(), Text: aggText.String(), ToolCalls: aggCalls, FinishReason: aggFinish, Usage: &stats,
		})
		if finalEnv == nil {
			finalEnv = map[string]any{"candidates": []any{}}
		}
		writeJSONDaemon(w, http.StatusOK, finalEnv)
	}
}
