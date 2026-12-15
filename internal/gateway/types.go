// Package gateway implements the unified Go sidecar model router, streaming adapters, and failover pool.
package gateway

import (
	"context"
	"net/http"
	"time"
)

// HTTPDoer is the hexagonal port for outbound HTTP requests (injected cleanly for production vs tests).
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

// Clock abstracts time progression for deterministic cooldown/failover tests without sleeps or test env branches.
type Clock interface {
	Now() time.Time
}

type realClock struct{}

func (realClock) Now() time.Time { return time.Now() }

// ModelSpec describes a normalized model capability exposed by a provider catalog.
type ModelSpec struct {
	ID            string `json:"id"`
	DisplayName   string `json:"displayName,omitempty"`
	Provider      string `json:"provider"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	MaxOutput     int    `json:"maxOutput,omitempty"`
	SupportsTools bool   `json:"supportsTools,omitempty"`
	Vision        bool   `json:"vision,omitempty"`
	Reasoning     bool   `json:"reasoning,omitempty"`
}

// AccountRef represents an active upstream credential and endpoint binding.
type AccountRef struct {
	ID               string            `json:"id"`
	Email            string            `json:"email"`
	Provider         string            `json:"provider"`
	BaseURL          string            `json:"baseUrl,omitempty"`
	APIKey           string            `json:"-"`
	AccessToken      string            `json:"-"`
	RefreshToken     string            `json:"-"`
	CustomHeaders    map[string]string `json:"-"`
	PaidMetered      bool              `json:"paidMetered,omitempty"`
	AllowUnauth      bool              `json:"allowUnauth,omitempty"`
	APIType          string            `json:"apiType,omitempty"`
	ReasoningEffort  string            `json:"reasoningEffort,omitempty"`
	ReasoningSummary string            `json:"reasoningSummary,omitempty"`
	ContextWindow    int               `json:"contextWindow,omitempty"`
	TierRank         int               `json:"tierRank,omitempty"`
	SwitchScore      int               `json:"switchScore,omitempty"`
}

// ContentPart represents text, reasoning, image, or tool call/result items in canonical form.
type ContentPart struct {
	Type     string `json:"type"` // text | thinking | image_url | tool_use | tool_result
	Text     string `json:"text,omitempty"`
	URL      string `json:"url,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	ID       string `json:"id,omitempty"`
	Name     string `json:"name,omitempty"`
	ArgsJSON string `json:"argsJson,omitempty"`
}

// Message is one canonical conversation turn.
type Message struct {
	Role  string        `json:"role"`
	Parts []ContentPart `json:"parts"`
}

// ToolDecl describes a JSON Schema function tool passed to an upstream model.
type ToolDecl struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

// GenerateRequest captures a normalized generation call routed to a ProviderAdapter.
type GenerateRequest struct {
	CascadeID       string         `json:"cascadeId,omitempty"`
	Model           string         `json:"model"`
	SystemPrompt    string         `json:"systemPrompt,omitempty"`
	Messages        []Message      `json:"messages"`
	Tools           []ToolDecl     `json:"tools,omitempty"`
	Temperature     *float64       `json:"temperature,omitempty"`
	MaxOutputTokens int            `json:"maxOutputTokens,omitempty"`
	ReasoningEffort string         `json:"reasoningEffort,omitempty"`
	Stream          bool           `json:"stream"`
	RawBody         map[string]any `json:"rawBody,omitempty"`
	RawNativeBody   []byte         `json:"-"`
}

// UsageStats captures token accounting returned by an upstream stream.
type UsageStats struct {
	InputTokens         int `json:"inputTokens"`
	OutputTokens        int `json:"outputTokens"`
	CachedInputTokens   int `json:"cachedInputTokens,omitempty"`
	ThinkingOutputToken int `json:"thinkingOutputTokens,omitempty"`
}

// StreamChunk represents one translated delta emitted toward the client.
type StreamChunk struct {
	Text         string        `json:"text,omitempty"`
	Thinking     string        `json:"thinking,omitempty"`
	ToolCalls    []ContentPart `json:"toolCalls,omitempty"`
	FinishReason string        `json:"finishReason,omitempty"`
	Usage        *UsageStats   `json:"usage,omitempty"`
}

// EventSink consumes translated stream chunks sequentially.
type EventSink func(chunk StreamChunk) error

// ErrorDecision classifies upstream HTTP failures for pool cooldown and failover.
type ErrorDecision struct {
	Retryable      bool          `json:"retryable"`
	AuthExpired    bool          `json:"authExpired"`
	QuotaExhausted bool          `json:"quotaExhausted"`
	Cooldown       time.Duration `json:"cooldown"`
	StatusCode     int           `json:"statusCode"`
	Message        string        `json:"message"`
}

// ProviderAdapter defines the unified hexagonal contract implemented by every LLM provider.
type ProviderAdapter interface {
	ID() string
	FetchCatalog(ctx context.Context, acct AccountRef) ([]ModelSpec, error)
	StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error)
	ClassifyError(status int, body []byte) ErrorDecision
}
