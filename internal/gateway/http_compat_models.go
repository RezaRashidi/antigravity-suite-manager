package gateway

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/openai/openai-go"
	"github.com/openai/openai-go/shared/constant"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

type compatAccountOpts struct {
	RouteKind string // "chat" | "responses" | "messages"
	Provider  string
	APIKey    string
	BaseURL   string
	Account   string
	Model     string
}

func isAPICompatProvider(prov string) bool {
	switch strings.ToLower(strings.TrimSpace(prov)) {
	case "openai", "openai_api_key", "codex", "codex_oauth", "anthropic", "gemini_api_key", "custom_endpoint":
		return true
	default:
		return false
	}
}

func hasCompatCredentials(rec *accounts.RawAccountRecord) bool {
	if rec == nil {
		return false
	}
	if rec.AllowUnauth && strings.EqualFold(rec.Provider, "custom_endpoint") {
		return true
	}
	return rec.APIKey.Raw() != "" || rec.AccessToken.Raw() != ""
}

func normalizeCompatAccountRef(rec *accounts.RawAccountRecord, routeKind string) AccountRef {
	ref := rawRecordToAccountRef(rec)
	switch strings.ToLower(strings.TrimSpace(ref.Provider)) {
	case "custom_endpoint":
		switch strings.ToLower(strings.TrimSpace(ref.APIType)) {
		case "anthropic":
			ref.Provider = "anthropic"
		case "google":
			ref.Provider = "gemini_api_key"
		}
	case "openai_api_key", "openai":
		if routeKind == "responses" {
			ref.APIType = "responses"
		} else if ref.APIType == "" {
			ref.APIType = "chat"
		}
	}
	return ref
}

func extractExplicitCompatKey(r *http.Request, bodyKey, sessionToken string) string {
	if k := strings.TrimSpace(bodyKey); k != "" {
		return k
	}
	if r == nil {
		return ""
	}
	isSession := func(tok string) bool {
		return sessionToken != "" && len(tok) == len(sessionToken) && subtle.ConstantTimeCompare([]byte(tok), []byte(sessionToken)) == 1
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		tok := strings.TrimSpace(auth[7:])
		if tok != "" && !isSession(tok) {
			return tok
		}
	}
	if key := strings.TrimSpace(r.Header.Get("x-api-key")); key != "" && !isSession(key) {
		return key
	}
	return ""
}

func collectCompatModelsForRecord(rec *accounts.RawAccountRecord) []openai.Model {
	if rec == nil || !isAPICompatProvider(rec.Provider) {
		return nil
	}
	prov := strings.ToLower(strings.TrimSpace(rec.Provider))
	const createdTS int64 = 1700000000
	var out []openai.Model
	switch prov {
	case "codex_oauth", "codex", "openai_api_key", "openai":
		owner := "openai"
		if prov == "codex_oauth" || prov == "codex" {
			owner = "openai-codex"
		}
		for _, m := range codexModelsForAccount(rec) {
			out = append(out, openai.Model{ID: m.ID, Created: createdTS, Object: constant.Model("model"), OwnedBy: owner})
		}
	case "gemini_api_key":
		slugs := cleanStringList(rec.RawDoc["available_models"])
		var filtered []string
		for _, raw := range slugs {
			s := strings.TrimPrefix(raw, "models/")
			if s != "" && !reNonChatGemini.MatchString(s) {
				filtered = append(filtered, s)
			}
		}
		if len(filtered) == 0 {
			filtered = defaultGeminiBYOKSlugs
		}
		for _, s := range filtered {
			out = append(out, openai.Model{ID: s, Created: createdTS, Object: constant.Model("model"), OwnedBy: "google"})
		}
	case "custom_endpoint":
		owner := strings.TrimSpace(rec.Label)
		if owner == "" {
			owner = "custom"
		}
		for _, sp := range customEndpointCatalogEntries(rec) {
			out = append(out, openai.Model{ID: sp.ID, Created: createdTS, Object: constant.Model("model"), OwnedBy: owner})
		}
	case "anthropic":
		ids := cleanStringList(rec.RawDoc["available_models"])
		if len(ids) == 0 {
			ids = []string{"claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"}
		}
		for _, id := range ids {
			out = append(out, openai.Model{ID: id, Created: createdTS, Object: constant.Model("model"), OwnedBy: "anthropic"})
		}
	}
	return out
}

func recordSupportsCompatModel(rec *accounts.RawAccountRecord, model string) bool {
	want := strings.ToLower(strings.TrimSpace(model))
	if want == "" {
		return false
	}
	for _, m := range collectCompatModelsForRecord(rec) {
		if strings.EqualFold(m.ID, want) {
			return true
		}
	}
	return false
}

func scoreCompatCandidate(rec *accounts.RawAccountRecord, opts compatAccountOpts, activeDefault string) int {
	score := 0
	if recordSupportsCompatModel(rec, opts.Model) {
		score += 100
	}
	prov := strings.ToLower(strings.TrimSpace(rec.Provider))
	lowMod := strings.ToLower(strings.TrimSpace(opts.Model))
	switch {
	case strings.HasPrefix(lowMod, "claude") && (prov == "anthropic" || (prov == "custom_endpoint" && strings.EqualFold(rec.APIFormat, "anthropic"))):
		score += 40
	case (strings.HasPrefix(lowMod, "gemini") || strings.HasPrefix(lowMod, "gemma")) && (prov == "gemini_api_key" || (prov == "custom_endpoint" && strings.EqualFold(rec.APIFormat, "google"))):
		score += 40
	case (strings.HasPrefix(lowMod, "gpt-") || strings.HasPrefix(lowMod, "o1") || strings.HasPrefix(lowMod, "o3") || strings.HasPrefix(lowMod, "o4")) && (prov == "openai_api_key" || prov == "openai" || prov == "codex_oauth" || prov == "codex"):
		score += 40
	}
	if opts.RouteKind == "messages" && (prov == "anthropic" || (prov == "custom_endpoint" && strings.EqualFold(rec.APIFormat, "anthropic"))) {
		score += 20
	}
	if opts.RouteKind == "responses" && (prov == "codex_oauth" || prov == "codex" || prov == "openai_api_key" || prov == "openai") {
		score += 20
	}
	if activeDefault != "" && strings.EqualFold(rec.Email, activeDefault) {
		score += 10
	}
	return score
}

func (d *DaemonServer) resolveCompatAccountAndBackups(r *http.Request, opts compatAccountOpts) (AccountRef, []AccountRef, int, string) {
	reqProv := strings.ToLower(strings.TrimSpace(opts.Provider))
	if reqProv == "google_oauth" {
		return AccountRef{}, nil, http.StatusBadRequest, "google_oauth is not supported on /v1/* API compat endpoints"
	}
	if strings.TrimSpace(opts.BaseURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), opts.BaseURL); err != nil {
			return AccountRef{}, nil, http.StatusBadRequest, err.Error()
		}
	}

	selAcct := strings.TrimSpace(opts.Account)
	if selAcct == "" && r != nil {
		selAcct = strings.TrimSpace(r.Header.Get("X-Antigravity-Account"))
	}
	store := accounts.GetCachedStore()
	manual := store != nil && strings.EqualFold(store.Policy.FailoverPolicy, "manual")
	if store != nil && d.pool != nil {
		d.pool.SetPolicy(FailoverPolicy{
			AllowPaidKeyFailover: store.Policy.AllowPaidKeyFailover,
			Manual:               manual,
		})
	}

	explicitKey := extractExplicitCompatKey(r, opts.APIKey, d.SessionToken())

	if selAcct != "" {
		if store == nil {
			return AccountRef{}, nil, http.StatusNotFound, "requested account not found"
		}
		var chosen *accounts.RawAccountRecord
		for _, rec := range store.Ordered {
			if rec == nil {
				continue
			}
			if strings.EqualFold(rec.Email, selAcct) || strings.EqualFold(rec.Label, selAcct) || strings.EqualFold(rec.DisplayEmail, selAcct) {
				chosen = rec
				break
			}
		}
		if chosen == nil {
			return AccountRef{}, nil, http.StatusNotFound, "requested account not found"
		}
		if !isAPICompatProvider(chosen.Provider) {
			return AccountRef{}, nil, http.StatusBadRequest, "google_oauth accounts are not supported on /v1/* API compat endpoints"
		}
		primary := normalizeCompatAccountRef(chosen, opts.RouteKind)
		if opts.BaseURL != "" {
			primary.BaseURL = opts.BaseURL
		}
		if explicitKey != "" {
			primary.APIKey = explicitKey
		}
		var backups []AccountRef
		if !manual {
			for _, rec := range store.Ordered {
				if rec == nil || strings.EqualFold(rec.Email, chosen.Email) || !isAPICompatProvider(rec.Provider) || !hasCompatCredentials(rec) {
					continue
				}
				backups = append(backups, normalizeCompatAccountRef(rec, opts.RouteKind))
			}
		}
		return primary, backups, 0, ""
	}

	if explicitKey != "" {
		prov := reqProv
		if prov == "" {
			if opts.RouteKind == "messages" {
				prov = "anthropic"
			} else {
				prov = "openai"
			}
		}
		if !isAPICompatProvider(prov) {
			return AccountRef{}, nil, http.StatusBadRequest, "unsupported provider for /v1/* compat endpoint"
		}
		if prov == "codex_oauth" {
			prov = "codex"
		} else if prov == "openai_api_key" {
			prov = "openai"
		}
		acct := AccountRef{ID: "req-" + prov, Provider: prov, BaseURL: opts.BaseURL, APIKey: explicitKey, APIType: "chat"}
		switch {
		case prov == "codex":
			acct.APIType = "codex"
			if acct.BaseURL == "" {
				acct.BaseURL = defaultCodexResponsesURL
			}
		case opts.RouteKind == "responses":
			acct.APIType = "responses"
		}
		return acct, nil, 0, ""
	}

	if store == nil || len(store.Ordered) == 0 {
		return AccountRef{}, nil, http.StatusBadRequest, "no API/BYOK account configured for /v1/* compat endpoint"
	}

	var eligible []*accounts.RawAccountRecord
	for _, rec := range store.Ordered {
		if rec == nil || !isAPICompatProvider(rec.Provider) || !hasCompatCredentials(rec) {
			continue
		}
		if reqProv != "" && !strings.EqualFold(rec.Provider, reqProv) {
			continue
		}
		eligible = append(eligible, rec)
	}
	if len(eligible) == 0 {
		return AccountRef{}, nil, http.StatusBadRequest, "no eligible API/BYOK account available (google_oauth is excluded from /v1/*)"
	}

	bestIdx := 0
	bestScore := -1
	for i, rec := range eligible {
		sc := scoreCompatCandidate(rec, opts, store.Snapshot.ActiveDefault)
		if d.pool != nil && !d.pool.IsHealthy(strings.ToLower(rec.Email)) {
			sc -= 1000
		}
		if sc > bestScore {
			bestScore = sc
			bestIdx = i
		}
	}
	primaryRec := eligible[bestIdx]
	primary := normalizeCompatAccountRef(primaryRec, opts.RouteKind)
	if opts.BaseURL != "" {
		primary.BaseURL = opts.BaseURL
	}
	var backups []AccountRef
	if !manual {
		for i, rec := range eligible {
			if i == bestIdx {
				continue
			}
			backups = append(backups, normalizeCompatAccountRef(rec, opts.RouteKind))
		}
	}
	return primary, backups, 0, ""
}

func (d *DaemonServer) handleOpenAICompatModels(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeCompatError(w, false, http.StatusMethodNotAllowed, "GET required")
		return
	}
	store := accounts.GetCachedStore()
	seen := map[string]bool{}
	models := make([]openai.Model, 0)
	if store != nil {
		for _, rec := range store.Ordered {
			if rec == nil || !isAPICompatProvider(rec.Provider) {
				continue
			}
			for _, m := range collectCompatModelsForRecord(rec) {
				k := strings.ToLower(m.ID)
				if seen[k] {
					continue
				}
				seen[k] = true
				models = append(models, m)
			}
		}
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   models,
	})
}

func writeCompatError(w http.ResponseWriter, isAnthropic bool, status int, msg string) {
	safe := redact.Text(msg)
	if status <= 0 {
		status = http.StatusBadGateway
	}
	errType := "api_error"
	switch status {
	case http.StatusBadRequest, http.StatusMethodNotAllowed:
		errType = "invalid_request_error"
	case http.StatusUnauthorized:
		errType = "authentication_error"
	case http.StatusForbidden:
		errType = "permission_error"
	case http.StatusNotFound:
		errType = "not_found_error"
	case http.StatusTooManyRequests:
		errType = "rate_limit_error"
	}
	if isAnthropic {
		writeJSONDaemon(w, status, map[string]any{
			"type":  "error",
			"error": map[string]any{"type": errType, "message": safe},
		})
		return
	}
	writeJSONDaemon(w, status, map[string]any{
		"error": map[string]any{"message": safe, "type": errType, "code": status},
	})
}

func statusFromCompatErr(err error) int {
	var httpErr *UpstreamHTTPError
	if errors.As(err, &httpErr) && httpErr.Decision.StatusCode >= 400 {
		if httpErr.Decision.StatusCode == 400 || httpErr.Decision.StatusCode == 401 ||
			httpErr.Decision.StatusCode == 403 || httpErr.Decision.StatusCode == 404 ||
			httpErr.Decision.StatusCode == 429 {
			return httpErr.Decision.StatusCode
		}
	}
	return http.StatusBadGateway
}

func mapOpenAIFinishReason(fr string, sawTools bool) string {
	switch strings.ToUpper(strings.TrimSpace(fr)) {
	case "MAX_TOKENS", "LENGTH":
		return "length"
	case "TOOL_CALLS":
		return "tool_calls"
	default:
		if sawTools {
			return "tool_calls"
		}
		return "stop"
	}
}

func mapAnthropicCompatStopReason(sr string, sawTools bool) string {
	switch strings.ToUpper(strings.TrimSpace(sr)) {
	case "MAX_TOKENS", "LENGTH":
		return "max_tokens"
	case "TOOL_CALLS":
		return "tool_use"
	default:
		if sawTools {
			return "tool_use"
		}
		return "end_turn"
	}
}

func writeSSEEvent(w http.ResponseWriter, fl http.Flusher, eventName string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if eventName != "" {
		if _, wErr := w.Write([]byte("event: " + eventName + "\n")); wErr != nil {
			return wErr
		}
	}
	if _, wErr := w.Write([]byte("data: ")); wErr != nil {
		return wErr
	}
	if _, wErr := w.Write(raw); wErr != nil {
		return wErr
	}
	if _, wErr := w.Write([]byte("\n\n")); wErr != nil {
		return wErr
	}
	if fl != nil {
		fl.Flush()
	}
	return nil
}

func openAIUsageObj(u UsageStats) openai.CompletionUsage {
	return openai.CompletionUsage{
		PromptTokens:     int64(u.InputTokens),
		CompletionTokens: int64(u.OutputTokens),
		TotalTokens:      int64(u.InputTokens + u.OutputTokens),
		PromptTokensDetails: openai.CompletionUsagePromptTokensDetails{
			CachedTokens: int64(u.CachedInputTokens),
		},
		CompletionTokensDetails: openai.CompletionUsageCompletionTokensDetails{
			ReasoningTokens: int64(u.ThinkingOutputToken),
		},
	}
}
