package gateway

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// UpstreamHTTPError wraps a classified HTTP error returned by a ProviderAdapter.
type UpstreamHTTPError struct {
	Decision    ErrorDecision
	ErrorID     string
	Account     string
	PrevAccount string
}

// Error formats the wrapped upstream error status and redacted message.
func (e *UpstreamHTTPError) Error() string {
	return fmt.Sprintf("upstream HTTP %d: %s", e.Decision.StatusCode, e.Decision.Message)
}

// FailoverPolicy controls account pool failover behavior.
type FailoverPolicy struct {
	AllowPaidKeyFailover bool `json:"allowPaidKeyFailover"`
	Manual               bool `json:"manual,omitempty"`
}

// RouterPool manages adapter registration, account cooldowns, and provider-safe failover.
type RouterPool struct {
	mu        sync.RWMutex
	clock     Clock
	adapters  map[string]ProviderAdapter
	cooldowns map[string]time.Time
	policy    FailoverPolicy
}

// NewRouterPool constructs a RouterPool with default clock (injectable via WithClock for tests).
func NewRouterPool(adapters ...ProviderAdapter) *RouterPool {
	p := &RouterPool{
		clock:     realClock{},
		adapters:  map[string]ProviderAdapter{},
		cooldowns: map[string]time.Time{},
	}
	for _, a := range adapters {
		p.Register(a)
	}
	return p
}

// WithClock overrides the clock used for cooldown expiration checks.
func (p *RouterPool) WithClock(c Clock) *RouterPool {
	if c != nil {
		p.mu.Lock()
		p.clock = c
		p.mu.Unlock()
	}
	return p
}

// SetPolicy sets failover policy options cleanly under lock.
func (p *RouterPool) SetPolicy(pol FailoverPolicy) {
	p.mu.Lock()
	p.policy = pol
	p.mu.Unlock()
}

// Register binds a ProviderAdapter by its canonical ID.
func (p *RouterPool) Register(a ProviderAdapter) {
	if a == nil {
		return
	}
	p.mu.Lock()
	p.adapters[strings.ToLower(strings.TrimSpace(a.ID()))] = a
	p.mu.Unlock()
}

// AdapterFor resolves an adapter matching account provider.
func (p *RouterPool) AdapterFor(provider string) (ProviderAdapter, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	k := strings.ToLower(strings.TrimSpace(provider))
	if a, ok := p.adapters[k]; ok {
		return a, true
	}
	if k == "custom_endpoint" || k == "openai_api_key" || k == "codex" {
		if a, ok := p.adapters["openai"]; ok {
			return a, true
		}
	}
	return nil, false
}

// MarkCooldown marks an account ID unhealthy until now + d.
func (p *RouterPool) MarkCooldown(accountID string, d time.Duration) {
	if accountID == "" || d <= 0 {
		return
	}
	p.mu.Lock()
	p.cooldowns[accountID] = p.clock.Now().Add(d)
	p.mu.Unlock()
}

// IsHealthy reports whether accountID has no active cooldown at current clock time.
func (p *RouterPool) IsHealthy(accountID string) bool {
	p.mu.RLock()
	until, ok := p.cooldowns[accountID]
	now := p.clock.Now()
	p.mu.RUnlock()
	return !ok || !now.Before(until)
}

// IsFailoverCompatible reports whether candidateAcc can take over a failed request from sourceAcc.
// Same-provider failover (e.g. rotating between two gemini_api_key or two openai_api_key keys)
// is permitted BEFORE checking AllowPaidKeyFailover; cross-provider fallback into paid keys is gated.
func (p *RouterPool) IsFailoverCompatible(sourceAcc, candidateAcc AccountRef) bool {
	if candidateAcc.ID == "" || candidateAcc.ID == sourceAcc.ID {
		return false
	}
	if !p.IsHealthy(candidateAcc.ID) {
		return false
	}
	srcProv := strings.ToLower(strings.TrimSpace(sourceAcc.Provider))
	if srcProv == "" {
		srcProv = "google_oauth"
	}
	candProv := strings.ToLower(strings.TrimSpace(candidateAcc.Provider))
	if candProv == "" {
		candProv = "google_oauth"
	}
	if candProv == srcProv {
		return true
	}
	p.mu.RLock()
	allowPaid := p.policy.AllowPaidKeyFailover
	p.mu.RUnlock()
	if !allowPaid && (candidateAcc.PaidMetered || candProv != srcProv) {
		return false
	}
	return candProv == "google_oauth" || candProv == "gemini_api_key" || candProv == "codex"
}

// OrderedCandidates prioritizes source first (unless in active cooldown under smart policy),
// then healthy compatible failover candidates. Under manual policy, only primary is returned.
func (p *RouterPool) OrderedCandidates(primary AccountRef, pool []AccountRef) []AccountRef {
	p.mu.RLock()
	manual := p.policy.Manual
	p.mu.RUnlock()
	if manual {
		return []AccountRef{primary}
	}
	var rest []AccountRef
	for _, c := range pool {
		if c.ID == primary.ID {
			continue
		}
		if p.IsFailoverCompatible(primary, c) {
			rest = append(rest, c)
		}
	}
	sort.SliceStable(rest, func(i, j int) bool {
		// Same-provider rotation precedes cross-provider fallback; within same provider, Paid Pro/Ultra and higher quota precede Free.
		sameI := strings.EqualFold(rest[i].Provider, primary.Provider)
		sameJ := strings.EqualFold(rest[j].Provider, primary.Provider)
		if sameI != sameJ {
			return sameI
		}
		if rest[i].TierRank != rest[j].TierRank {
			return rest[i].TierRank > rest[j].TierRank
		}
		return rest[i].SwitchScore > rest[j].SwitchScore
	})
	if !p.IsHealthy(primary.ID) && len(rest) > 0 {
		return append(rest, primary)
	}
	return append([]AccountRef{primary}, rest...)
}

// ExecuteStream streams a GenerateRequest across candidates, failing over cleanly ONLY before
// substantive response output has been committed to the client sink.
func (p *RouterPool) ExecuteStream(ctx context.Context, primary AccountRef, pool []AccountRef, req GenerateRequest, emit EventSink) (AccountRef, UsageStats, error) {
	candidates := p.OrderedCandidates(primary, pool)
	var lastErr error
	for _, cand := range candidates {
		if err := ctx.Err(); err != nil {
			return AccountRef{}, UsageStats{}, err
		}
		adapter, ok := p.AdapterFor(cand.Provider)
		if !ok {
			lastErr = fmt.Errorf("no provider adapter registered for %q", cand.Provider)
			continue
		}
		committed := false
		guardedEmit := func(ch StreamChunk) error {
			// Only commit once real output or finish arrives; metadata-only preflight chunks must not lock retries.
			if ch.Text != "" || ch.Thinking != "" || len(ch.ToolCalls) > 0 || ch.FinishReason != "" {
				committed = true
			}
			return emit(ch)
		}
		usage, err := adapter.StreamGenerate(ctx, cand, req, guardedEmit)
		if err == nil {
			return cand, usage, nil
		}
		lastErr = err
		var httpErr *UpstreamHTTPError
		if errors.As(err, &httpErr) {
			if httpErr.Decision.Cooldown > 0 {
				p.MarkCooldown(cand.ID, httpErr.Decision.Cooldown)
			}
			if !httpErr.Decision.Retryable {
				return cand, usage, err
			}
		}
		if committed || ctx.Err() != nil {
			return cand, usage, err
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no healthy candidates available")
	}
	return AccountRef{}, UsageStats{}, lastErr
}
