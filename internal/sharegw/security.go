package sharegw

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

var lsSharedTransport = &http.Transport{
	DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
	TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, // Loopback Language Server TLS
	},
	MaxIdleConns:        64,
	MaxIdleConnsPerHost: 32,
	IdleConnTimeout:     90 * time.Second,
}

var lsWSTransport = &http.Transport{
	DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
	TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, // Loopback Language Server TLS
	},
	MaxIdleConns:        16,
	MaxIdleConnsPerHost: 16,
	IdleConnTimeout:     90 * time.Second,
}

var lsMintClient = &http.Client{
	Timeout:   2500 * time.Millisecond,
	Transport: lsSharedTransport,
}

const gatewayHTMLCSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: data:; manifest-src 'self'; connect-src 'self' ws: wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"

const serverHTMLCSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: data:; manifest-src 'self'; connect-src 'self' ws: wss:; worker-src 'self' blob: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"

func hashUserAgent(ua string) string {
	ua = strings.TrimSpace(ua)
	if ua == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("agy-ua-v1:" + ua))
	return hex.EncodeToString(sum[:12])
}

func summarizeUserAgent(ua string) string {
	low := strings.ToLower(strings.TrimSpace(ua))
	if low == "" {
		return ""
	}
	browser := "Browser"
	switch {
	case strings.Contains(low, "edg/"):
		browser = "Edge"
	case strings.Contains(low, "firefox/"):
		browser = "Firefox"
	case strings.Contains(low, "chrome/") || strings.Contains(low, "chromium/"):
		browser = "Chrome"
	case strings.Contains(low, "safari/"):
		browser = "Safari"
	case strings.Contains(low, "curl/"):
		browser = "curl"
	}
	osName := ""
	switch {
	case strings.Contains(low, "android"):
		osName = "Android"
	case strings.Contains(low, "iphone") || strings.Contains(low, "ipad"):
		osName = "iOS"
	case strings.Contains(low, "windows"):
		osName = "Windows"
	case strings.Contains(low, "mac os x"):
		osName = "macOS"
	case strings.Contains(low, "linux"):
		osName = "Linux"
	}
	if osName != "" {
		return browser + " (" + osName + ")"
	}
	return browser
}

func extractHostname(rawHost string) string {
	h := strings.TrimSpace(strings.ToLower(rawHost))
	if h == "" {
		return ""
	}
	if strings.Contains(h, "://") {
		if u, err := url.Parse(h); err == nil {
			h = strings.ToLower(u.Hostname())
		}
	}
	if strings.HasPrefix(h, "[") {
		if end := strings.IndexByte(h, ']'); end > 0 {
			return h[1:end]
		}
	}
	if colon := strings.IndexByte(h, ':'); colon > 0 {
		h = h[:colon]
	}
	return strings.TrimSpace(h)
}

func normalizeServerDomain(raw string) string {
	dom := strings.TrimSpace(strings.ToLower(raw))
	dom = strings.TrimPrefix(dom, "https://")
	dom = strings.TrimPrefix(dom, "http://")
	if idx := strings.IndexByte(dom, '/'); idx >= 0 {
		dom = dom[:idx]
	}
	return strings.TrimRight(dom, "/")
}

// IsRequestOverHTTPS inspects TLS termination and trusted reverse-proxy headers cleanly.
func IsRequestOverHTTPS(r *http.Request, trustProxy bool) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	if trustProxy && IsLoopbackSocket(r.RemoteAddr) {
		for _, part := range nonEmptySplitComma(r.Header.Get("X-Forwarded-Proto")) {
			if strings.EqualFold(part, "https") {
				return true
			}
		}
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Scheme")), "https") ||
			strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Ssl")), "on") ||
			strings.EqualFold(strings.TrimSpace(r.Header.Get("Front-End-Https")), "on") {
			return true
		}
	}
	return false
}

// IsAllowedGatewayHostHeader validates Host / rightmost X-Forwarded-Host against configured Domain and LAN strictness.
func IsAllowedGatewayHostHeader(r *http.Request, cfg Config, isServerReq bool) bool {
	if r == nil {
		return false
	}
	hostHdr := strings.TrimSpace(r.Host)
	if hostHdr == "" {
		return !isServerReq
	}
	hostname := extractHostname(hostHdr)
	if hostname == "" {
		return false
	}
	cfgHost := extractHostname(normalizeServerDomain(cfg.Domain))
	if cfg.StrictDomainOnly && cfgHost != "" && isServerReq {
		xfParts := nonEmptySplitComma(r.Header.Get("X-Forwarded-Host"))
		xfHost := ""
		if cfg.TrustProxy && IsLoopbackSocket(r.RemoteAddr) && len(xfParts) > 0 {
			xfHost = extractHostname(xfParts[len(xfParts)-1])
		}
		return hostname == cfgHost || xfHost == cfgHost
	}
	return true
}

func nonEmptySplitComma(raw string) []string {
	var out []string
	for _, s := range strings.Split(raw, ",") {
		t := strings.TrimSpace(s)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func normalizeGatewayHost(rawHost, scheme string) string {
	h := strings.ToLower(strings.TrimSpace(rawHost))
	if h == "" {
		return ""
	}
	if strings.EqualFold(scheme, "https") && strings.HasSuffix(h, ":443") {
		h = strings.TrimSuffix(h, ":443")
	} else if strings.EqualFold(scheme, "http") && strings.HasSuffix(h, ":80") {
		h = strings.TrimSuffix(h, ":80")
	}
	return h
}

// IsSameOriginGatewayRequest protects Share/Server endpoints and WebSocket upgrades from CSWSH/CSRF.
func IsSameOriginGatewayRequest(r *http.Request, cfg Config) bool {
	if r == nil {
		return false
	}
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if sfs == "cross-site" || (cfg.Enabled && sfs == "same-site") {
		return false
	}
	orig := strings.TrimSpace(r.Header.Get("Origin"))
	if orig == "" {
		return true
	}
	if strings.EqualFold(orig, "null") {
		return false
	}
	u, err := url.Parse(orig)
	if err != nil || (!strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https")) {
		return false
	}
	origHost := normalizeGatewayHost(u.Host, u.Scheme)
	host := normalizeGatewayHost(r.Host, u.Scheme)
	overHTTPS := IsRequestOverHTTPS(r, cfg.TrustProxy)
	schemeMatches := func() bool {
		if overHTTPS {
			return strings.EqualFold(u.Scheme, "https")
		}
		return true
	}
	if host != "" && origHost == host {
		return schemeMatches()
	}
	cfgDom := normalizeServerDomain(cfg.Domain)
	if cfg.TrustProxy && IsLoopbackSocket(r.RemoteAddr) {
		xfParts := nonEmptySplitComma(r.Header.Get("X-Forwarded-Host"))
		if len(xfParts) > 0 {
			xfHost := normalizeGatewayHost(xfParts[len(xfParts)-1], u.Scheme)
			if xfHost == origHost && ((cfgDom != "" && extractHostname(xfHost) == extractHostname(cfgDom)) || (host != "" && xfHost == host) || (cfg.Enabled && !cfg.StrictDomainOnly)) {
				return schemeMatches()
			}
		}
	}
	if cfg.Enabled && cfgDom != "" && extractHostname(origHost) == extractHostname(cfgDom) {
		return schemeMatches()
	}
	return false
}

// IsSameOriginGatewayMutationAllowed blocks cross-site/form/unexpected-CT state mutations.
func IsSameOriginGatewayMutationAllowed(r *http.Request, cfg Config) bool {
	if !IsSameOriginGatewayRequest(r, cfg) {
		return false
	}
	if strings.EqualFold(r.Method, http.MethodGet) || strings.EqualFold(r.Method, http.MethodHead) || strings.EqualFold(r.Method, http.MethodOptions) {
		return true
	}
	if strings.TrimSpace(r.Header.Get("Origin")) == "" {
		ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
		te := strings.ToLower(strings.TrimSpace(r.Header.Get("Transfer-Encoding")))
		hasBody := strings.Contains(te, "chunked") || r.ContentLength > 0 || (r.Header.Get("Content-Length") != "" && strings.TrimSpace(r.Header.Get("Content-Length")) != "0")
		if (hasBody || ct != "") &&
			!strings.Contains(ct, "application/json") &&
			!strings.Contains(ct, "application/proto") &&
			!strings.Contains(ct, "application/connect") &&
			!strings.Contains(ct, "application/x-www-form-urlencoded") {
			return false
		}
	}
	return true
}

func isEntryPrefetchRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if strings.EqualFold(r.Method, http.MethodHead) {
		return true
	}
	for _, h := range []string{"Purpose", "Sec-Purpose", "X-Moz"} {
		if strings.Contains(strings.ToLower(r.Header.Get(h)), "prefetch") {
			return true
		}
	}
	return false
}

func extractLocalAddrIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	v := r.Context().Value(http.LocalAddrContextKey)
	if v == nil {
		return ""
	}
	switch addr := v.(type) {
	case *net.TCPAddr:
		if addr != nil && addr.IP != nil {
			return NormalizeSocketIP(addr.IP.String())
		}
	case net.Addr:
		if addr != nil {
			return NormalizeSocketIP(addr.String())
		}
	}
	return ""
}

func isSocketAllowedForShare(entry ShareEntry, r *http.Request, cfg Config) bool {
	lan := strings.TrimSpace(entry.LANIP)
	if norm := NormalizeSocketIP(lan); norm != "" {
		lan = norm
	}
	if lan == "" || lan == "0.0.0.0" {
		return true
	}
	// Never trust attacker-controlled Host header to satisfy LANIP or loopback pinning.
	localSocketIP := extractLocalAddrIP(r)
	if localSocketIP == "" {
		return false
	}
	clientIP := ResolveClientIP(r, cfg.TrustProxy)
	if localSocketIP == lan {
		if lan == "127.0.0.1" || lan == "::1" {
			return clientIP == "127.0.0.1" || clientIP == "::1" ||
				(entry.UseDomain && cfg.Domain != "" && IsLoopbackSocket(r.RemoteAddr) &&
					extractHostname(r.Host) == extractHostname(normalizeServerDomain(cfg.Domain)))
		}
		return true
	}
	if (localSocketIP == "127.0.0.1" || localSocketIP == "::1") &&
		(clientIP == "127.0.0.1" || clientIP == "::1") &&
		IsLoopbackSocket(r.RemoteAddr) {
		return true
	}
	if entry.UseDomain && cfg.Domain != "" &&
		(localSocketIP == "127.0.0.1" || localSocketIP == "::1") &&
		IsLoopbackSocket(r.RemoteAddr) {
		cfgHost := extractHostname(normalizeServerDomain(cfg.Domain))
		if cfgHost != "" && extractHostname(r.Host) == cfgHost {
			return true
		}
	}
	return false
}

func effectiveAllowFiles(entry *ShareEntry) bool {
	if entry == nil {
		return true
	}
	if entry.Scope == "full" {
		return true
	}
	return entry.AllowFiles
}

func matchesDeviceLock(boundIP, boundUAHash, clientIP, uaHash string, _ bool) bool {
	if boundIP != "" && boundIP != clientIP {
		return false
	}
	if boundUAHash != "" && boundUAHash != uaHash {
		return false
	}
	return true
}

// NormalizeLoginNextPath constrains post-login redirects strictly to safe relative local paths.
func NormalizeLoginNextPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || !strings.HasPrefix(s, "/") || strings.HasPrefix(s, "//") || strings.ContainsRune(s, '\\') || strings.HasPrefix(s, "/_auth/") {
		return "/"
	}
	return s
}

const maxPasswordBytes = 256

// scryptVerifySem bounds concurrent 16 MiB scrypt work to prevent OOM DoS under parallel login floods.
var scryptVerifySem = make(chan struct{}, 4)

func hashServerPasswordWithScrypt(pw, salt string) string {
	if len(pw) > maxPasswordBytes {
		return ""
	}
	scryptVerifySem <- struct{}{}
	defer func() { <-scryptVerifySem }()
	dk, err := scrypt.Key([]byte(pw), []byte(salt), 16384, 8, 1, 64)
	if err != nil {
		return ""
	}
	return hex.EncodeToString(dk)
}

func verifyServerPasswordHash(pw, salt, stored string) bool {
	if stored == "" || len(pw) > maxPasswordBytes {
		return false
	}
	// Support both legacy 64-char SHA-256 hashes and v3/v4 128-char scrypt hashes seamlessly.
	if len(stored) == 128 && salt != "" {
		h := hashServerPasswordWithScrypt(pw, salt)
		return len(h) == len(stored) && subtle.ConstantTimeCompare([]byte(h), []byte(stored)) == 1
	}
	h := hashServerPasswordWithSalt(pw, salt)
	return len(h) == len(stored) && subtle.ConstantTimeCompare([]byte(h), []byte(stored)) == 1
}

func (s *Server) mintLSBootstrapToken(ctx context.Context, ls LSAuthInfo) string {
	if ls.Port <= 0 || ls.CSRFToken == "" {
		return ""
	}
	key := fmt.Sprintf("mint:%d", ls.Port)
	v, err, _ := s.mintFlight.Do(key, func() (any, error) {
		cCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
		defer cancel()
		for _, sc := range getLSSchemeOrder(ls.Port) {
			req, rErr := http.NewRequestWithContext(cCtx, http.MethodPost, fmt.Sprintf("%s://127.0.0.1:%d/auth/mint", sc, ls.Port), bytes.NewReader([]byte("{}")))
			if rErr != nil {
				continue
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", fmt.Sprintf("%s://127.0.0.1:%d", sc, ls.Port))
			req.Header.Set("x-codeium-csrf-token", ls.CSRFToken)
			resp, dErr := lsMintClient.Do(req)
			if dErr != nil {
				continue
			}
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
			_ = resp.Body.Close()
			setLSSchemeCached(ls.Port, sc)
			if resp.StatusCode == http.StatusOK {
				var doc map[string]any
				if json.Unmarshal(raw, &doc) == nil {
					if tok, _ := doc["bootstrapToken"].(string); strings.TrimSpace(tok) != "" {
						return strings.TrimSpace(tok), nil
					}
					if tok, _ := doc["token"].(string); strings.TrimSpace(tok) != "" {
						return strings.TrimSpace(tok), nil
					}
				}
			}
			return "", nil
		}
		return "", nil
	})
	if err != nil {
		return ""
	}
	tok, _ := v.(string)
	return tok
}

// SanitizeShareForClient prepares a ShareEntry for UI/API responses while redacting other callers' tokens.
func SanitizeShareForClient(sh ShareEntry, redactTokens bool) ShareEntry {
	out := sh
	out.PasswordHash = ""
	if out.Scope == "" {
		out.Scope = "chat"
	}
	if out.Mode == "" {
		if out.Interactive {
			out.Mode = "interactive"
		} else {
			out.Mode = "readonly"
		}
	}
	if out.CascadeID == "" {
		out.CascadeID = out.ConversationID
	}
	if out.ConnectedIPs == nil {
		out.ConnectedIPs = []string{}
	}
	if redactTokens {
		out.Token = ""
		out.DomainURL = ""
		out.URL = ""
		out.URLs = []URLCandidate{}
		out.TokenRedacted = true
	}
	return out
}
