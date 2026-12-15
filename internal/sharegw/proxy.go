package sharegw

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/gorilla/websocket"
)

var (
	lsSchemeMu    sync.Mutex
	lsSchemeCache = map[int]string{}
	reHasExt      = regexp.MustCompile(`\.[a-zA-Z0-9]{2,6}$`)
	lsProxyBufs   = &proxyBufferPool{
		pool: sync.Pool{
			New: func() any {
				b := make([]byte, 32*1024)
				return &b
			},
		},
	}
)

type proxyBufferPool struct {
	pool sync.Pool
}

func (p *proxyBufferPool) Get() []byte {
	return *(p.pool.Get().(*[]byte))
}

func (p *proxyBufferPool) Put(b []byte) {
	if cap(b) >= 32*1024 {
		b = b[:32*1024]
		p.pool.Put(&b)
	}
}

func isTestRuntime() bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return true
	}
	if len(os.Args) > 0 {
		exe := strings.ToLower(os.Args[0])
		if strings.HasSuffix(exe, ".test") || strings.HasSuffix(exe, ".test.exe") {
			return true
		}
	}
	return false
}

func (s *Server) resolveLSAuth() LSAuthInfo {
	s.mu.RLock()
	cur := s.lsAuth
	s.mu.RUnlock()
	if cur.Port > 0 {
		if cur.PID > 0 && !isTestRuntime() && !paths.IsProcessAlive(cur.PID) {
			if fresh := discoverLSAuthFallback(); fresh.Port > 0 {
				s.RegisterLS(fresh)
				return fresh
			}
			s.RegisterLS(LSAuthInfo{})
			return LSAuthInfo{}
		}
		return cur
	}
	if isTestRuntime() {
		return cur
	}
	if fresh := discoverLSAuthFallback(); fresh.Port > 0 {
		s.RegisterLS(fresh)
		return fresh
	}
	return LSAuthInfo{}
}

func discoverLSAuthFallback() LSAuthInfo {
	if ep, ok := paths.DiscoverLSRuntime(); ok && ep.Port > 0 && ep.CSRFToken != "" {
		return LSAuthInfo{Port: ep.Port, CSRFToken: ep.CSRFToken, PID: ep.PID}
	}
	return LSAuthInfo{}
}

func setGuestCookie(w http.ResponseWriter, token, sid string, overHTTPS bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     guestSessionCookieName,
		Value:    token + ":" + sid,
		Path:     "/",
		HttpOnly: true,
		Secure:   overHTTPS,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Server) resolveGuestFromCookie(r *http.Request) (ShareEntry, string, bool) {
	c, err := r.Cookie(guestSessionCookieName)
	if err != nil || c == nil {
		return ShareEntry{}, "", false
	}
	tok, sid, ok := strings.Cut(c.Value, ":")
	if !ok || tok == "" || sid == "" {
		return ShareEntry{}, "", false
	}
	s.mu.RLock()
	cfg := s.cfg
	entry, exists := s.shares[tok]
	if !exists || entry.Revoked || (entry.ExpiresAt > 0 && time.Now().UnixMilli() >= entry.ExpiresAt) {
		s.mu.RUnlock()
		return ShareEntry{}, "", false
	}
	if !isSocketAllowedForShare(entry, r, cfg) {
		s.mu.RUnlock()
		return ShareEntry{}, "", false
	}
	ip := ResolveClientIP(r, cfg.TrustProxy)
	uaHash := hashUserAgent(r.Header.Get("User-Agent"))
	valid := s.verifyGuestSessionLocked(tok, sid, entry, cfg, ip, uaHash, websocket.IsWebSocketUpgrade(r))
	s.mu.RUnlock()
	if !valid {
		return ShareEntry{}, "", false
	}
	return entry, sid, true
}

func rewriteShareUpstreamPath(r *http.Request, csrf string) (upPath, rawQuery string, isSPA bool) {
	_, _, p, _, _ := parseSharePath(r.URL.Path)
	isSPA = strings.EqualFold(r.Method, http.MethodGet) && !isConnectRPCPath(p) && !reHasExt.MatchString(p) &&
		(strings.HasPrefix(p, "/c/") || strings.HasPrefix(p, "/chat/") || strings.HasPrefix(p, "/view/") ||
			strings.HasPrefix(p, "/forked/") || p == "/settings" || p == "/customizations" || p == "/sidecars" || p == "/feeds")
	rawQuery = r.URL.RawQuery
	if isSPA {
		p = "/"
	}
	if csrf != "" && strings.Contains(rawQuery, "guest-proxy-session") {
		rawQuery = strings.ReplaceAll(rawQuery, "guest-proxy-session", url.QueryEscape(csrf))
	}
	return p, rawQuery, isSPA
}

func getLSSchemeOrder(port int) []string {
	lsSchemeMu.Lock()
	cached := lsSchemeCache[port]
	lsSchemeMu.Unlock()
	if cached == "https" {
		return []string{"https", "http"}
	}
	return []string{"http", "https"}
}

func setLSSchemeCached(port int, scheme string) {
	lsSchemeMu.Lock()
	lsSchemeCache[port] = scheme
	lsSchemeMu.Unlock()
}

func (s *Server) proxyToLSWithShare(w http.ResponseWriter, r *http.Request, ls LSAuthInfo, entry *ShareEntry) {
	_, _, effectivePath, _, _ := parseSharePath(r.URL.Path)
	var dec RPCDecision
	isRPC := isConnectRPCPath(effectivePath)
	isGetOrHead := strings.EqualFold(r.Method, http.MethodGet) || strings.EqualFold(r.Method, http.MethodHead)
	isWS := websocket.IsWebSocketUpgrade(r)
	needsBodyBuffer := (entry != nil && entry.Scope != "full") || (isRPC && isGetOrHead)
	var bodyBuf []byte
	var hasBufferedBody bool
	if needsBodyBuffer && r.Body != nil {
		var err error
		bodyBuf, err = io.ReadAll(io.LimitReader(r.Body, maxRPCBodyBytes+1))
		if err != nil || len(bodyBuf) > maxRPCBodyBytes {
			http.Error(w, `{"error":"Payload too large"}`, http.StatusRequestEntityTooLarge)
			return
		}
		hasBufferedBody = true
	}
	if isRPC && isGetOrHead && len(bodyBuf) > 0 {
		http.Error(w, `{"error":"GET/HEAD must not include a request body"}`, http.StatusBadRequest)
		return
	}
	if isRPC && entry != nil && entry.Scope != "full" {
		checkBuf := bodyBuf
		if isGetOrHead {
			checkBuf = ExtractConnectGetMessageBuf(r.URL.RequestURI())
		}
		dec = EvaluateRPCPermission(effectivePath, checkBuf, entry)
		if !dec.Allowed {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(maxInt(403, dec.Status))
			_ = json.NewEncoder(w).Encode(map[string]string{
				"code":    "permission_denied",
				"message": "Blocked by share policy (" + dec.Reason + ")",
			})
			return
		}
		if dec.EmptySafeResponse {
			ct := strings.ToLower(r.Header.Get("Content-Type"))
			if strings.Contains(ct, "json") || ct == "" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("{}"))
			} else {
				w.Header().Set("Content-Type", "application/proto")
				w.WriteHeader(http.StatusOK)
			}
			return
		}
	}

	upPath, upQuery, isSPA := rewriteShareUpstreamPath(r, ls.CSRFToken)
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()
	isRemote := isRemoteBrowserClient(r, cfg)

	schemes := getLSSchemeOrder(ls.Port)
	fallback := ""
	if len(schemes) > 1 {
		fallback = schemes[1]
	}
	transport := lsSharedTransport
	if isWS {
		transport = lsWSTransport
	}
	needsPlainUpstream := isSPA || !reHasExt.MatchString(upPath) || dec.FilterList || dec.FilterSummaries

	var serveAttempt func(curLS LSAuthInfo, scheme, nextFallback string, allowLSRefresh bool, rw http.ResponseWriter, origReq *http.Request)
	serveAttempt = func(curLS LSAuthInfo, scheme, nextFallback string, allowLSRefresh bool, rw http.ResponseWriter, origReq *http.Request) {
		targetURL, _ := url.Parse(fmt.Sprintf("%s://127.0.0.1:%d", scheme, curLS.Port))
		gotResponse := false
		rp := &httputil.ReverseProxy{
			Transport:     transport,
			BufferPool:    lsProxyBufs,
			FlushInterval: -1, // immediate SSE / chunked flush
			Director: func(upReq *http.Request) {
				upReq.URL.Scheme = targetURL.Scheme
				upReq.URL.Host = targetURL.Host
				upReq.URL.Path = upPath
				upReq.URL.RawPath = ""
				upReq.URL.RawQuery = upQuery
				upReq.Host = targetURL.Host
				stripHeaders := []string{
					"Cookie", "Referer", "Keep-Alive",
					"X-Agy-Session-Token", "X-Turbo-Token", "X-Agy-Gateway-Internal",
					"X-Agy-Remote-Gateway", "X-Agy-Share-Scope",
				}
				if needsPlainUpstream {
					stripHeaders = append(stripHeaders, "Accept-Encoding")
				}
				if !isWS {
					stripHeaders = append(stripHeaders, "Connection")
				}
				for _, h := range stripHeaders {
					upReq.Header.Del(h)
				}
				upReq.Header.Set("Origin", fmt.Sprintf("%s://%s", scheme, targetURL.Host))
				if curLS.CSRFToken != "" {
					if entry != nil && entry.Scope == "full" {
						if cur := strings.TrimSpace(upReq.Header.Get("x-codeium-csrf-token")); cur == "" || cur == "guest-proxy-session" {
							upReq.Header.Set("x-codeium-csrf-token", curLS.CSRFToken)
						}
					} else {
						upReq.Header.Set("x-codeium-csrf-token", curLS.CSRFToken)
					}
				}
				if hasBufferedBody {
					upReq.Body = io.NopCloser(bytes.NewReader(bodyBuf))
					upReq.ContentLength = int64(len(bodyBuf))
				}
			},
			ModifyResponse: func(upRes *http.Response) error {
				if scheme == "http" && nextFallback == "https" && upRes.StatusCode == http.StatusBadRequest {
					peek, _ := io.ReadAll(io.LimitReader(upRes.Body, 256))
					if strings.Contains(strings.ToLower(string(peek)), "https server") {
						_ = upRes.Body.Close()
						return fmt.Errorf("upstream requires https")
					}
					upRes.Body = struct {
						io.Reader
						io.Closer
					}{
						Reader: io.MultiReader(bytes.NewReader(peek), upRes.Body),
						Closer: upRes.Body,
					}
				}
				gotResponse = true
				setLSSchemeCached(curLS.Port, scheme)
				ct := strings.ToLower(upRes.Header.Get("Content-Type"))
				isHTML := strings.Contains(ct, "text/html")
				needsList := dec.FilterList
				needsSum := dec.FilterSummaries
				if !isHTML && !needsList && !needsSum {
					upRes.Header.Del("Set-Cookie")
					return nil
				}
				payload, rErr := io.ReadAll(io.LimitReader(upRes.Body, maxBufferedUpstreamSize+1))
				_ = upRes.Body.Close()
				if rErr != nil || len(payload) > maxBufferedUpstreamSize {
					return fmt.Errorf("upstream response exceeded %d bytes", maxBufferedUpstreamSize)
				}
				for _, h := range []string{"Set-Cookie", "Content-Encoding", "Transfer-Encoding", "Content-Security-Policy", "Content-Security-Policy-Report-Only", "Cross-Origin-Opener-Policy", "Content-Length"} {
					upRes.Header.Del(h)
				}
				if isHTML {
					upRes.Header.Set("X-Frame-Options", "SAMEORIGIN")
					upRes.Header.Set("X-Content-Type-Options", "nosniff")
					upRes.Header.Set("Referrer-Policy", "same-origin")
					isSrvSess := entry == nil
					csp := gatewayHTMLCSP
					if isSrvSess {
						csp = serverHTMLCSP
					}
					upRes.Header.Set("Content-Security-Policy", csp)
					txt := sanitizeHTMLHeadForBrowser(string(payload), entry)
					bootTok := ""
					if (isSrvSess || (entry != nil && entry.Scope == "full")) && strings.EqualFold(origReq.Method, http.MethodGet) && !reHTMLCsrf.MatchString(txt) {
						bootTok = s.mintLSBootstrapToken(origReq.Context(), curLS)
					}
					inject := buildGuestHTMLInjection(entry, isSrvSess, isRemote, bootTok)
					if strings.Contains(txt, "</head>") {
						txt = strings.Replace(txt, "</head>", inject+"\n</head>", 1)
					} else {
						txt = inject + "\n" + txt
					}
					payload = []byte(txt)
				} else if needsList {
					if strings.Contains(ct, "json") && entry != nil {
						cid := entry.CascadeID
						if cid == "" {
							cid = entry.ConversationID
						}
						if strings.Contains(ct, "connect+json") {
							payload = filterConnectJSONFrames(payload, func(inner []byte) []byte {
								return filterTrajectoriesJSON(inner, cid)
							})
						} else {
							payload = filterTrajectoriesJSON(payload, cid)
						}
					} else {
						// Fail closed for binary protobuf (application/proto, application/connect+proto):
						// without compiled proto descriptors, foreign conversation entries cannot be safely stripped.
						payload = []byte{}
					}
				} else if needsSum {
					if strings.Contains(ct, "json") && entry != nil {
						cid := entry.CascadeID
						if cid == "" {
							cid = entry.ConversationID
						}
						allowFiles := effectiveAllowFiles(entry)
						if strings.Contains(ct, "connect+json") {
							payload = filterConnectJSONFrames(payload, func(inner []byte) []byte {
								return filterSummariesJSON(inner, cid, allowFiles)
							})
						} else {
							payload = filterSummariesJSON(payload, cid, allowFiles)
						}
					} else {
						// Fail closed for binary protobuf summaries/workspaces.
						payload = []byte{}
					}
				}
				upRes.Body = io.NopCloser(bytes.NewReader(payload))
				upRes.ContentLength = int64(len(payload))
				upRes.Header.Set("Content-Length", strconv.Itoa(len(payload)))
				return nil
			},
			ErrorHandler: func(errRW http.ResponseWriter, _ *http.Request, pErr error) {
				if !gotResponse && origReq.Context().Err() == nil && (hasBufferedBody || isGetOrHead || origReq.ContentLength == 0) {
					if nextFallback != "" {
						serveAttempt(curLS, nextFallback, "", allowLSRefresh, errRW, origReq.Clone(origReq.Context()))
						return
					}
					if allowLSRefresh && !isTestRuntime() {
						if fresh := discoverLSAuthFallback(); fresh.Port > 0 && fresh.Port != curLS.Port {
							s.RegisterLS(fresh)
							upPath, upQuery, _ = rewriteShareUpstreamPath(origReq, fresh.CSRFToken)
							nextSch := getLSSchemeOrder(fresh.Port)
							fb := ""
							if len(nextSch) > 1 {
								fb = nextSch[1]
							}
							serveAttempt(fresh, nextSch[0], fb, false, errRW, origReq.Clone(origReq.Context()))
							return
						}
					}
				}
				errRW.Header().Set("Content-Type", "application/json")
				errRW.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(errRW).Encode(map[string]any{"ok": false, "error": "Language Server unreachable: " + pErr.Error()})
			},
		}
		rp.ServeHTTP(rw, origReq)
	}
	serveAttempt(ls, schemes[0], fallback, true, w, r)
}
