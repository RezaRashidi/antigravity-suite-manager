package sharegw

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type rateBucket struct {
	count     int
	windowEnd time.Time
	lockUntil time.Time
}

// RateLimiter tracks failed auth / brute-force attempts per client IP and protects active bans from eviction.
type RateLimiter struct {
	mu         sync.Mutex
	buckets    map[string]*rateBucket
	maxEntries int
	maxFails   int
	window     time.Duration
	lockout    time.Duration
	nowFn      func() time.Time
}

// NewRateLimiter constructs a bounded RateLimiter that never drops active lockouts on map overflow.
func NewRateLimiter(maxEntries, maxFails int, window, lockout time.Duration) *RateLimiter {
	if maxEntries <= 0 {
		maxEntries = 1024
	}
	if maxFails <= 0 {
		maxFails = 5
	}
	return &RateLimiter{
		buckets:    map[string]*rateBucket{},
		maxEntries: maxEntries,
		maxFails:   maxFails,
		window:     window,
		lockout:    lockout,
		nowFn:      time.Now,
	}
}

// ResolveClientIP extracts client IP from RemoteAddr, trusting X-Forwarded-For/X-Real-IP ONLY when trustProxy is true.
func ResolveClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if first, _, _ := strings.Cut(xff, ","); strings.TrimSpace(first) != "" {
				return strings.TrimSpace(first)
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	if host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr)); err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

// IsBlocked reports whether ip is currently locked out.
func (rl *RateLimiter) IsBlocked(ip string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	b, ok := rl.buckets[ip]
	if !ok {
		return false
	}
	now := rl.nowFn()
	return !b.lockUntil.IsZero() && now.Before(b.lockUntil)
}

// RecordFailure increments failed attempt count for ip and returns whether ip is now locked.
func (rl *RateLimiter) RecordFailure(ip string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	now := rl.nowFn()
	if len(rl.buckets) >= rl.maxEntries {
		rl.pruneUnlocked(now)
	}
	b, ok := rl.buckets[ip]
	if !ok || now.After(b.windowEnd) {
		b = &rateBucket{count: 0, windowEnd: now.Add(rl.window)}
		rl.buckets[ip] = b
	}
	b.count++
	if b.count >= rl.maxFails {
		b.lockUntil = now.Add(rl.lockout)
		return true
	}
	return false
}

// Reset clears failures for ip upon valid login.
func (rl *RateLimiter) Reset(ip string) {
	rl.mu.Lock()
	delete(rl.buckets, ip)
	rl.mu.Unlock()
}

func (rl *RateLimiter) pruneUnlocked(now time.Time) {
	// Never evict entries with an active lockUntil ban; only prune expired/unlocked buckets.
	for k, b := range rl.buckets {
		locked := !b.lockUntil.IsZero() && now.Before(b.lockUntil)
		if !locked && now.After(b.windowEnd) {
			delete(rl.buckets, k)
		}
	}
	if len(rl.buckets) < rl.maxEntries {
		return
	}
	for k, b := range rl.buckets {
		locked := !b.lockUntil.IsZero() && now.Before(b.lockUntil)
		if !locked {
			delete(rl.buckets, k)
			if len(rl.buckets) < rl.maxEntries {
				return
			}
		}
	}
}
