package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func (d *DaemonServer) isCascadeInActiveShare(cascadeID string) bool {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		return false
	}
	if d.shareSrv != nil {
		for _, sh := range d.shareSrv.ListShares("") {
			if sh.Revoked {
				continue
			}
			if strings.EqualFold(strings.TrimSpace(sh.CascadeID), cid) || strings.EqualFold(strings.TrimSpace(sh.ConversationID), cid) {
				return true
			}
		}
	}
	nowMs := time.Now().UnixMilli()
	type shareItem struct {
		CascadeID      string `json:"cascadeId"`
		ConversationID string `json:"conversationId"`
		ExpiresAt      int64  `json:"expiresAt"`
		Revoked        bool   `json:"revoked"`
	}
	for _, fn := range []string{"shares.json", "share_store.json"} {
		raw, err := os.ReadFile(filepath.Join(paths.ConfigDir(), fn))
		if err != nil {
			continue
		}
		var docMap struct {
			Shares map[string]shareItem `json:"shares"`
		}
		if json.Unmarshal(raw, &docMap) == nil {
			for _, sh := range docMap.Shares {
				if sh.Revoked || (sh.ExpiresAt > 0 && nowMs >= sh.ExpiresAt) {
					continue
				}
				if strings.EqualFold(strings.TrimSpace(sh.CascadeID), cid) || strings.EqualFold(strings.TrimSpace(sh.ConversationID), cid) {
					return true
				}
			}
		}
		var docArr struct {
			Shares []shareItem `json:"shares"`
		}
		if json.Unmarshal(raw, &docArr) == nil {
			for _, sh := range docArr.Shares {
				if sh.Revoked || (sh.ExpiresAt > 0 && nowMs >= sh.ExpiresAt) {
					continue
				}
				if strings.EqualFold(strings.TrimSpace(sh.CascadeID), cid) || strings.EqualFold(strings.TrimSpace(sh.ConversationID), cid) {
					return true
				}
			}
		}
	}
	return false
}

func (d *DaemonServer) tryInterceptInChatCommand(w http.ResponseWriter, r *http.Request, bodyObj map[string]any, cascadeID string, store *accounts.CachedStore) bool {
	if !strings.Contains(r.URL.Path, "streamGenerateContent") || bodyObj == nil {
		return false
	}
	inner, _ := bodyObj["request"].(map[string]any)
	if inner == nil {
		inner = bodyObj
	}
	contents, _ := inner["contents"].([]any)
	if len(contents) == 0 {
		return false
	}
	var text string
	for i := len(contents) - 1; i >= 0; i-- {
		cm, ok := contents[i].(map[string]any)
		if !ok {
			continue
		}
		role, _ := cm["role"].(string)
		if role != "" && role != "user" {
			continue
		}
		parts, _ := cm["parts"].([]any)
		for _, p := range parts {
			if pm, ok := p.(map[string]any); ok {
				if t, _ := pm["text"].(string); t != "" {
					text += t
				}
			}
		}
		break
	}
	cmd := strings.TrimSpace(text)
	if !strings.HasPrefix(cmd, "/accounts") && !strings.HasPrefix(cmd, "/switch") && !strings.HasPrefix(cmd, "/whoami") {
		return false
	}
	isNonLocalOrGuest := strings.TrimSpace(r.Header.Get("X-Agy-Remote-Gateway")) == "1" ||
		(r.Host != "" && !isLoopbackHost(r.Host)) ||
		!isAllowedLocalOrigin(strings.TrimSpace(r.Header.Get("Origin"))) ||
		strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") ||
		d.isCascadeInActiveShare(cascadeID)

	snap := store.Snapshot
	curEmail := snap.ActiveDefault
	if cascadeID != "" && store.Bindings != nil {
		if v, ok := store.Bindings[cascadeID]; ok {
			switch bt := v.(type) {
			case string:
				if bt != "" {
					curEmail = bt
				}
			case map[string]any:
				if em, _ := bt["email"].(string); em != "" {
					curEmail = em
				}
			}
		}
	}
	var reply string
	if isNonLocalOrGuest {
		reply = "❌ Account commands (`/accounts`, `/whoami`, `/switch`) are disabled for remote or guest sessions."
	} else if strings.HasPrefix(cmd, "/switch") {
		arg := strings.TrimSpace(strings.TrimPrefix(cmd, "/switch"))
		var target *accounts.Account
		for i := range snap.Accounts {
			a := &snap.Accounts[i]
			if strconv.Itoa(i+1) == arg || strings.Contains(strings.ToLower(a.Email), strings.ToLower(arg)) {
				target = a
				break
			}
		}
		if target != nil {
			_ = accounts.SetChatBinding(cascadeID, target.Email, "")
			if cascadeID == "" || cascadeID == "__default__" || cascadeID == "default" || strings.HasPrefix(cascadeID, "draft_") || strings.HasPrefix(cascadeID, "chat_") {
				_ = accounts.SetActive(target.Email)
			}
			accounts.InvalidateCache()
			reply = fmt.Sprintf("✓ **Switched conversation to:** `%s`\n\nAll subsequent messages in this session will use this account.", target.Email)
			d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: curEmail, ToAccount: target.Email, Reason: "remote_command"})
		} else {
			reply = fmt.Sprintf("❌ Account not found for: `%s`\n\nType `/accounts` to view available accounts.", arg)
		}
	} else if strings.HasPrefix(cmd, "/whoami") {
		prov := "google_oauth"
		for _, a := range snap.Accounts {
			if strings.EqualFold(a.Email, curEmail) && a.Provider != "" {
				prov = a.Provider
				break
			}
		}
		reply = fmt.Sprintf("### 👤 Active Account\n\n**Current Chat Bound To:** `%s` (%s)", curEmail, prov)
	} else {
		var sb strings.Builder
		sb.WriteString(fmt.Sprintf("### 👤 Antigravity Accounts\n\n**Current Chat Bound To:** `%s`\n\n**Available Accounts:**\n", curEmail))
		for i, a := range snap.Accounts {
			cur := ""
			if strings.EqualFold(a.Email, curEmail) {
				cur = " *(Current)*"
			}
			sb.WriteString(fmt.Sprintf("%d. `%s` (%s)%s\n", i+1, a.Email, a.Provider, cur))
		}
		sb.WriteString("\n*To switch account, send:* `/switch <number or email>`")
		reply = sb.String()
	}
	env := map[string]any{
		"response": map[string]any{
			"candidates": []any{map[string]any{
				"content":      map[string]any{"parts": []any{map[string]any{"text": reply}}},
				"finishReason": "STOP",
			}},
		},
	}
	raw, _ := json.Marshal(env)
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", raw)
	return true
}

func extractGoogleUsageTail(tail []byte, promptTok, cacheTok, candTok, thinkTok *int) {
	for _, m := range reGemUsage.FindAllSubmatch(tail, -1) {
		val, _ := strconv.Atoi(string(m[2]))
		switch string(m[1]) {
		case "promptTokenCount":
			if val > *promptTok {
				*promptTok = val
			}
		case "cachedContentTokenCount":
			if val > *cacheTok {
				*cacheTok = val
			}
		case "candidatesTokenCount":
			if val > *candTok {
				*candTok = val
			}
		case "thoughtsTokenCount":
			if val > *thinkTok {
				*thinkTok = val
			}
		}
	}
}

func (d *DaemonServer) executeAdapterAsCloudCode(w http.ResponseWriter, r *http.Request, acct AccountRef, req GenerateRequest, isSSE bool, wd *StreamWatchdog) (bool, error) {
	start := time.Now()
	routeAcct := acct
	if acct.Provider == "custom_endpoint" {
		switch strings.ToLower(strings.TrimSpace(acct.APIType)) {
		case "anthropic":
			routeAcct.Provider = "anthropic"
		case "google":
			routeAcct.Provider = "gemini_api_key"
		}
	}
	fl, _ := w.(http.Flusher)
	wroteHeaders := false
	var aggText, aggThink strings.Builder
	var aggCalls []ContentPart
	var aggFinish string

	var streamID string
	var stats UsageStats
	var streamErr error
	if d.usageStore != nil {
		streamID = d.usageStore.BeginStreamWithID(req.CascadeID, acct.Email, acct.Provider, req.Model)
		defer func() {
			errMsg := ""
			if wd != nil && wd.Reason() != "" {
				errMsg = wd.Reason()
			} else if streamErr != nil {
				errMsg = streamErr.Error()
			}
			d.usageStore.EndStreamByID(streamID, req.CascadeID, acct.Email, acct.Provider, req.Model, stats.InputTokens, stats.CachedInputTokens, stats.OutputTokens, stats.ThinkingOutputToken, errMsg)
		}()
	}

	_, stats, streamErr = d.pool.ExecuteStream(r.Context(), routeAcct, nil, req, func(c StreamChunk) error {
		if wd != nil {
			if c.Thinking != "" && c.Text == "" && len(c.ToolCalls) == 0 {
				if wd.RecordThinking(c.Thinking) {
					return context.Canceled
				}
			} else {
				wd.RecordActivity(c.Text != "" || len(c.ToolCalls) > 0)
			}
		}
		if d.usageStore != nil && (c.Text != "" || c.Thinking != "" || len(c.ToolCalls) > 0) {
			outB := int64(len(c.Text))
			if outB == 0 && len(c.ToolCalls) > 0 {
				for _, tc := range c.ToolCalls {
					outB += int64(len(tc.Name) + len(tc.ArgsJSON))
				}
				if outB == 0 {
					outB = 1
				}
			}
			isThinkOnly := c.Thinking != "" && c.Text == "" && len(c.ToolCalls) == 0
			d.usageStore.UpdateStreamChunkByID(streamID, outB, int64(len(c.Thinking)), isThinkOnly)
		}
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
		payload := buildCloudCodeSSEEnvelope(c)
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
	if isSSE && streamErr == nil && !wroteHeaders {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		wroteHeaders = true
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
		if fl != nil {
			fl.Flush()
		}
	}
	if !isSSE && streamErr == nil {
		if aggFinish == "" {
			aggFinish = "STOP"
		}
		finalEnv := buildCloudCodeSSEEnvelope(StreamChunk{
			Thinking:     aggThink.String(),
			Text:         aggText.String(),
			ToolCalls:    aggCalls,
			FinishReason: aggFinish,
			Usage:        &stats,
		})
		if finalEnv == nil {
			finalEnv = map[string]any{"response": map[string]any{"candidates": []any{}}}
		}
		raw, _ := json.Marshal(finalEnv)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		wroteHeaders = true
		_, _ = w.Write(raw)
	}
	if d.usageStore != nil && streamErr == nil {
		d.usageStore.RecordTurn(usage.TurnRecord{
			CascadeID:  req.CascadeID,
			Account:    acct.Email,
			Provider:   acct.Provider,
			Model:      req.Model,
			PromptTok:  stats.InputTokens,
			CachedTok:  stats.CachedInputTokens,
			OutputTok:  stats.OutputTokens,
			ThoughtTok: stats.ThinkingOutputToken,
			DurationMs: time.Since(start).Milliseconds(),
		})
	}
	return wroteHeaders, streamErr
}

func rawRecordToAccountRef(rec *accounts.RawAccountRecord) AccountRef {
	prov := strings.ToLower(strings.TrimSpace(rec.Provider))
	if prov == "" {
		prov = "google_oauth"
	}
	hdrs := make(map[string]string, len(rec.CustomHeaders)+1)
	for k, v := range rec.CustomHeaders {
		hdrs[k] = v
	}
	if rec.ChatGPTAccountID != "" {
		hdrs["ChatGPT-Account-Id"] = rec.ChatGPTAccountID
	}
	var rSummary string
	if rec.RawDoc != nil {
		if rs, _ := rec.RawDoc["reasoning_summary"].(string); rs != "" {
			rSummary = strings.ToLower(strings.TrimSpace(rs))
		}
	}
	ref := AccountRef{
		ID:               strings.ToLower(rec.Email),
		Email:            rec.Email,
		Provider:         prov,
		BaseURL:          rec.BaseURL,
		APIKey:           rec.APIKey.Raw(),
		AccessToken:      rec.AccessToken.Raw(),
		RefreshToken:     rec.RefreshToken.Raw(),
		CustomHeaders:    hdrs,
		PaidMetered:      rec.PaidMetered,
		AllowUnauth:      rec.AllowUnauth,
		APIType:          rec.APIFormat,
		ReasoningSummary: rSummary,
		ContextWindow:    rec.ContextWindow,
		TierRank:         inferAccountTierRank(rec),
	}
	if prov == "codex_oauth" || prov == "codex" {
		ref.Provider = "codex"
		ref.APIType = "codex"
		if ref.BaseURL == "" {
			ref.BaseURL = defaultCodexResponsesURL
		}
	}
	return ref
}

func isTransientHTTP2Err(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "http2: response body closed") ||
		strings.Contains(low, "timeout awaiting response headers") ||
		strings.Contains(low, "client connection lost") ||
		strings.Contains(low, "goaway") ||
		strings.Contains(low, "rst_stream") ||
		strings.Contains(low, "stream error") ||
		strings.Contains(low, "unexpected eof") ||
		strings.Contains(low, "connection reset") ||
		strings.Contains(low, "broken pipe") ||
		strings.Contains(low, "use of closed network connection") ||
		low == "eof"
}

func normalizeAntigravityUA(incoming string) string {
	tr := strings.TrimSpace(incoming)
	low := strings.ToLower(tr)
	if strings.HasPrefix(low, "antigravity/") && strings.Contains(low, "aidev_client") {
		return tr
	}
	if strings.HasPrefix(low, "antigravity/") && !strings.Contains(low, "python") && !strings.Contains(low, "go-http-client") {
		return tr
	}
	return accounts.AuthenticUserAgent()
}

func isSafeNativeForwardHeader(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" {
		return false
	}
	if strings.HasPrefix(low, "x-agy-") || strings.HasPrefix(low, "proxy-") {
		return false
	}
	return strings.HasPrefix(low, "x-goog-") ||
		strings.HasPrefix(low, "x-aicode-") ||
		strings.HasPrefix(low, "x-client-") ||
		strings.HasPrefix(low, "x-cloudaicompanion-") ||
		strings.HasPrefix(low, "x-vertex-ai-") ||
		low == "accept" ||
		low == "accept-language"
}

func copySafeNativeLSHeaders(dst, src http.Header) {
	if dst == nil || src == nil {
		return
	}
	for k, vals := range src {
		if !isSafeNativeForwardHeader(k) {
			continue
		}
		for _, v := range vals {
			if tr := strings.TrimSpace(v); tr != "" {
				dst.Add(k, tr)
			}
		}
	}
}

func isInsufficientScopeBody(body []byte) bool {
	low := strings.ToLower(string(body))
	return strings.Contains(low, "insufficient authentication scopes") ||
		strings.Contains(low, "insufficient_scope") ||
		strings.Contains(low, "access_token_scope_insufficient")
}

func maybeWriteInsufficientScopePassThrough(w http.ResponseWriter, reqPath string, resp *http.Response, errRaw []byte) bool {
	if resp == nil || resp.StatusCode != http.StatusForbidden || !isAiCodeRPC(reqPath) || !isInsufficientScopeBody(errRaw) {
		return false
	}
	for k, vals := range resp.Header {
		if !strings.EqualFold(k, "Content-Encoding") && !strings.EqualFold(k, "Content-Length") {
			w.Header()[k] = vals
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(errRaw)
	return true
}
