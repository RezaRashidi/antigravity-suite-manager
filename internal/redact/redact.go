// Package redact provides canonical secret, API key, and proxy credential redaction across logs and JSON payloads.
package redact

import (
	"net/url"
	"regexp"
	"strings"
)

var (
	reLogSecretToken = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}|\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z_.-]{10,}|1//[0-9A-Za-z_.-]{10,})`)
	reLogQueryKey    = regexp.MustCompile(`(?i)([?&](?:key|api_key|token|access_token|refresh_token)=)[^&\s"']+`)
	reURLCreds       = regexp.MustCompile(`(?i)(https?|socks5h?|socks4)://([^/\s:@]*):([^/\s@]+)@`)
)

// ProxyURL masks password credentials inside a proxy URL or raw string containing proxy URLs.
func ProxyURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if u, err := url.Parse(s); err == nil && u.Scheme != "" && u.Host != "" {
		if u.User != nil {
			if _, hasPass := u.User.Password(); hasPass {
				u.User = url.UserPassword(u.User.Username(), "***")
				return u.String()
			}
		}
		return s
	}
	return reURLCreds.ReplaceAllString(s, "$1://$2:***@")
}

// Text redacts bearer tokens, API keys, refresh tokens, query secrets, and embedded proxy URL credentials.
func Text(s string) string {
	if s == "" {
		return ""
	}
	out := reURLCreds.ReplaceAllString(s, "$1://$2:***@")
	out = reLogQueryKey.ReplaceAllString(out, "$1[REDACTED]")
	out = reLogSecretToken.ReplaceAllStringFunc(out, func(m string) string {
		if strings.HasPrefix(strings.ToLower(m), "bearer ") {
			return "Bearer [REDACTED]"
		}
		return "[REDACTED]"
	})
	return out
}

// IsMaskedPlaceholder reports whether val is a redacted UI sentinel such as "***".
func IsMaskedPlaceholder(val string) bool {
	t := strings.TrimSpace(val)
	return t == "***" || t == "[REDACTED]"
}
