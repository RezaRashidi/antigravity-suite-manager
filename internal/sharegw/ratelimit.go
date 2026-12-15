package sharegw

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

type rateBucket struct {
	count     int
	windowEnd time.Time
	lockUntil time.Time
	tb        *rate.Limiter
}

// RateLimiter tracks failed auth / brute-force attempts per key (IP or ipuser:ip:user) using
// golang.org/x/time/rate plus bounded fail-closed lockout retention.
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
	if window <= 0 {
		window = 5 * time.Minute
	}
	if lockout <= 0 {
		lockout = 15 * time.Minute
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

// NormalizeSocketIP strips ports/brackets and IPv6-mapped IPv4 prefixes into canonical IP form.
func NormalizeSocketIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(s); err == nil && host != "" {
		s = host
	}
	s = strings.Trim(s, "[]")
	if zoneIdx := strings.IndexByte(s, '%'); zoneIdx > 0 {
		s = s[:zoneIdx]
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.String()
}

// IsLoopbackSocket reports whether r.RemoteAddr originates from loopback (127.0.0.1 / ::1).
func IsLoopbackSocket(remoteAddr string) bool {
	ip := NormalizeSocketIP(remoteAddr)
	return ip == "127.0.0.1" || ip == "::1"
}

// ResolveClientIP extracts client IP from RemoteAddr, trusting the rightmost non-loopback
// X-Forwarded-For (or X-Real-IP) ONLY when trustProxy is enabled and the direct peer is loopback.
func ResolveClientIP(r *http.Request, trustProxy bool) string {
	if r == nil {
		return "unknown"
	}
	rawIP := NormalizeSocketIP(r.RemoteAddr)
	if rawIP == "" {
		rawIP = strings.TrimSpace(r.RemoteAddr)
	}
	if trustProxy && IsLoopbackSocket(r.RemoteAddr) {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			parts := strings.Split(xff, ",")
			valid := make([]string, 0, len(parts))
			for _, p := range parts {
				if norm := NormalizeSocketIP(p); norm != "" {
					valid = append(valid, norm)
				}
			}
			for i := len(valid) - 1; i >= 0; i-- {
				if valid[i] != "127.0.0.1" && valid[i] != "::1" {
					return valid[i]
				}
			}
			if len(valid) > 0 {
				return valid[0]
			}
		}
		if xri := NormalizeSocketIP(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	if rawIP == "" {
		return "unknown"
	}
	return rawIP
}

// IsBlocked reports whether key is currently locked out.
func (l *RateLimiter) IsBlocked(key string) bool {
	if l == nil || key == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, ok := l.buckets[key]
	if !ok {
		return false
	}
	if !b.lockUntil.IsZero() && now.Before(b.lockUntil) {
		return true
	}
	if now.After(b.windowEnd) {
		delete(l.buckets, key)
	}
	return false
}

// RecordFailure increments failure counter for key and returns true if key transitioned into lockout.
func (l *RateLimiter) RecordFailure(key string) bool {
	if l == nil || key == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, ok := l.buckets[key]
	if !ok || (now.After(b.windowEnd) && (b.lockUntil.IsZero() || !now.Before(b.lockUntil))) {
		l.evictUnlocked(now)
		ratePerSec := rate.Every(l.window / time.Duration(maxInt(1, l.maxFails)))
		b = &rateBucket{
			windowEnd: now.Add(l.window),
			tb:        rate.NewLimiter(ratePerSec, l.maxFails),
		}
		l.buckets[key] = b
	}
	if b.tb != nil {
		_ = b.tb.AllowN(now, 1)
	}
	b.count++
	if b.count >= l.maxFails {
		b.lockUntil = now.Add(l.lockout)
		return true
	}
	return false
}

// Reset clears lockout and attempt count for key after valid authentication.
func (l *RateLimiter) Reset(key string) {
	if l == nil || key == "" {
		return
	}
	l.mu.Lock()
	delete(l.buckets, key)
	l.mu.Unlock()
}

// ResetAll clears all active rate-limit buckets and lockouts (e.g., when admin updates credentials).
func (l *RateLimiter) ResetAll() {
	if l == nil {
		return
	}
	l.mu.Lock()
	clear(l.buckets)
	l.mu.Unlock()
}

func (l *RateLimiter) evictUnlocked(now time.Time) {
	if len(l.buckets) < l.maxEntries {
		return
	}
	for k, v := range l.buckets {
		if (v.lockUntil.IsZero() || !now.Before(v.lockUntil)) && now.After(v.windowEnd) {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) < l.maxEntries {
		return
	}
	// Evict only non-locked buckets first so spray attacks cannot evict active lockouts.
	for k, v := range l.buckets {
		if v.lockUntil.IsZero() || !now.Before(v.lockUntil) {
			delete(l.buckets, k)
			if len(l.buckets) < l.maxEntries {
				return
			}
		}
	}
	// Hard cap: if all remaining entries are locked, evict earliest-expiring locked buckets.
	for len(l.buckets) >= l.maxEntries {
		var victim string
		var earliest time.Time
		for k, v := range l.buckets {
			if victim == "" || v.lockUntil.Before(earliest) {
				victim = k
				earliest = v.lockUntil
			}
		}
		if victim == "" {
			break
		}
		delete(l.buckets, victim)
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
