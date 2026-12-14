package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

func (d *DaemonServer) handleOpenAICompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var body struct {
		Model           string           `json:"model"`
		CascadeID       string           `json:"cascade_id"`
		Provider        string           `json:"provider"`
		APIKey          string           `json:"api_key"`
		BaseURL         string           `json:"base_url"`
		ReasoningEffort string           `json:"reasoning_effort"`
		MaxOutputTokens int              `json:"max_output_tokens"`
		Messages        []map[string]any `json:"messages"`
		Stream          *bool            `json:"stream"`
	}
	if !decodeJSONStrict(w, r, 4<<20, &body, "invalid request JSON") {
		return
	}
	req := GenerateRequest{
		CascadeID:       body.CascadeID,
		Model:           body.Model,
		ReasoningEffort: body.ReasoningEffort,
		MaxOutputTokens: body.MaxOutputTokens,
		Stream:          body.Stream == nil || *body.Stream,
	}
	for _, m := range body.Messages {
		role, _ := m["role"].(string)
		txt, _ := m["content"].(string)
		req.Messages = append(req.Messages, Message{Role: role, Parts: []ContentPart{{Type: "text", Text: txt}}})
	}
	if strings.TrimSpace(body.BaseURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), body.BaseURL); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
	}
	prov := strings.TrimSpace(body.Provider)
	if prov == "" {
		prov = "openai"
	}
	acct := AccountRef{ID: "req-" + prov, Provider: prov, BaseURL: body.BaseURL, APIKey: body.APIKey, APIType: "chat"}
	if strings.HasSuffix(r.URL.Path, "/responses") {
		acct.APIType = "responses"
	}
	streamResponseSSE(w, r, d.pool, acct, nil, req)
}

func (d *DaemonServer) handleAnthropicCompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var body struct {
		Model     string           `json:"model"`
		MaxTokens int              `json:"max_tokens"`
		BaseURL   string           `json:"base_url"`
		APIKey    string           `json:"api_key"`
		Messages  []map[string]any `json:"messages"`
	}
	if !decodeJSONStrict(w, r, 4<<20, &body, "invalid request JSON") {
		return
	}
	if strings.TrimSpace(body.BaseURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), body.BaseURL); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
	}
	req := GenerateRequest{Model: body.Model, MaxOutputTokens: body.MaxTokens, Stream: true}
	for _, m := range body.Messages {
		role, _ := m["role"].(string)
		txt, _ := m["content"].(string)
		req.Messages = append(req.Messages, Message{Role: role, Parts: []ContentPart{{Type: "text", Text: txt}}})
	}
	acct := AccountRef{ID: "req-anthropic", Provider: "anthropic", BaseURL: body.BaseURL, APIKey: body.APIKey}
	streamResponseSSE(w, r, d.pool, acct, nil, req)
}

func streamResponseSSE(w http.ResponseWriter, r *http.Request, pool *RouterPool, primary AccountRef, backups []AccountRef, req GenerateRequest) {
	flusher, _ := w.(http.Flusher)
	headersSent := false
	emit := func(ch StreamChunk) error {
		if !headersSent {
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			headersSent = true
		}
		raw, _ := json.Marshal(ch)
		_, wErr := fmt.Fprintf(w, "data: %s\n\n", raw)
		if flusher != nil {
			flusher.Flush()
		}
		return wErr
	}
	_, _, err := pool.ExecuteStream(r.Context(), primary, backups, req, emit)
	if err != nil && !headersSent {
		writeJSONDaemon(w, http.StatusBadGateway, map[string]string{"error": redact.Text(err.Error())})
		return
	}
	if headersSent {
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}
}

func writeJSONDaemon(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
