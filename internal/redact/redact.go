// Package redact provides canonical secret, API key, and proxy credential redaction across logs and JSON payloads.
package redact

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
)

// Secret wraps an API key, OAuth token, or proxy credential so accidental JSON serialization,
// fmt.Sprintf, or logging emits a masked value instead of the raw secret.
type Secret string

// Raw returns the underlying secret value ONLY for explicit outbound auth or disk storage.
func (s Secret) Raw() string { return string(s) }

// String prevents fmt formatting from ever exposing raw credentials in logs.
func (s Secret) String() string {
	if strings.TrimSpace(string(s)) == "" {
		return ""
	}
	return "[REDACTED]"
}

// GoString prevents %#v formatting from exposing raw credentials.
func (s Secret) GoString() string { return s.String() }

// MarshalJSON serializes non-empty secrets as masked strings so state endpoints never leak keys.
func (s Secret) MarshalJSON() ([]byte, error) {
	return json.Marshal(s.String())
}

// PreserveMasked returns existing when incoming is empty or a masked UI placeholder ("***", "[REDACTED]"),
// or preserves embedded URL passwords when a client submits http://user:***@host.
func PreserveMasked(incoming, existing string) string {
	t := strings.TrimSpace(incoming)
	if t == "" || IsMaskedPlaceholder(t) {
		return existing
	}
	uIn, err1 := url.Parse(t)
	uEx, err2 := url.Parse(strings.TrimSpace(existing))
	if err1 == nil && err2 == nil && uIn.User != nil && uEx.User != nil {
		if inPW, hasIn := uIn.User.Password(); hasIn && IsMaskedPlaceholder(inPW) {
			if exPW, hasEx := uEx.User.Password(); hasEx && strings.EqualFold(uIn.Host, uEx.Host) && strings.EqualFold(uIn.Scheme, uEx.Scheme) {
				uIn.User = url.UserPassword(uIn.User.Username(), exPW)
				return uIn.String()
			}
		}
	}
	return t
}

var (
	reLogSecretToken  = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}|\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z_.-]{10,}|1//[0-9A-Za-z_.-]{10,})`)
	reCaseSecretToken = regexp.MustCompile(`\b(GOCSPX-[0-9A-Za-z_-]{10,}|AQ\.[0-9A-Za-z_.-]{10,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{4,})?)`)
	reLogQueryKey     = regexp.MustCompile(`(?i)([?&](?:key|api_key|token|access_token|refresh_token|client_secret)=)[^&\s"']+`)
	reJSONSecretField = regexp.MustCompile(`(?i)("(?:api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|id_token|x-api-key|x-codeium-csrf-token|x-goog-api-key)"\s*:\s*)"[^"]+"`)
	reSecretHeader    = regexp.MustCompile(`(?im)\b(x-api-key|x-codeium-csrf-token|x-goog-api-key|x-agy-session-token|x-agy-egress-token|x-turbo-token|proxy-authorization)(\s*:\s*|\s*=\s*)([^\s,;}"']+)`)
	reURLCreds        = regexp.MustCompile(`(?i)(https?|socks5h?|socks4)://([^/\s:@]*):([^/\s@]+)@`)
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
	out = reJSONSecretField.ReplaceAllString(out, `$1"[REDACTED]"`)
	out = reSecretHeader.ReplaceAllString(out, "$1$2[REDACTED]")
	out = reCaseSecretToken.ReplaceAllString(out, "[REDACTED]")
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
