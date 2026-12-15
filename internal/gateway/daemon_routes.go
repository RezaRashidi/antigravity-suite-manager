package gateway

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

func init() {
	gin.SetMode(gin.ReleaseMode)
}

func generateHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (d *DaemonServer) isValidInternalGateway(r *http.Request) bool {
	if strings.TrimSpace(r.Header.Get("X-Agy-Remote-Gateway")) != "1" || d.internalGWToken == "" {
		return false
	}
	got := strings.TrimSpace(r.Header.Get("X-Agy-Gateway-Internal"))
	return len(got) == len(d.internalGWToken) && subtle.ConstantTimeCompare([]byte(got), []byte(d.internalGWToken)) == 1
}

// aclMiddleware enforces origin/host/token security scopes across all Gin routes.
func (d *DaemonServer) aclMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		r := c.Request
		w := c.Writer
		corrID := CorrelationIDFromRequest(r)
		r = r.WithContext(WithCorrelationID(r.Context(), corrID))
		c.Request = r
		w.Header().Set("X-Antigravity-Corr-Id", corrID)
		if hasTraversalOrUnsafePath(r) {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden: invalid path"})
			return
		}
		orig := strings.TrimSpace(r.Header.Get("Origin"))
		remoteGW := strings.TrimSpace(r.Header.Get("X-Agy-Remote-Gateway")) == "1"
		crossSite := strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site")
		scope := RouteScope(cleanDaemonPath(r.URL.Path))
		validHost := isLoopbackHost(r.Host) || r.Host == ""
		if scope == ScopeLocalLS {
			validHost = isAllowedLSHost(r.Host, orig)
		}
		validLocalOrigin := isAllowedLocalOrigin(orig) && !remoteGW && !crossSite && validHost
		if orig != "" && validLocalOrigin {
			w.Header().Set("Access-Control-Allow-Origin", orig)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Agy-Session-Token, x-api-key, X-Antigravity-Account, X-Antigravity-Corr-Id, X-Agy-Test-Corr")
			w.Header().Set("Access-Control-Expose-Headers", "X-Antigravity-Error-Id, X-Antigravity-Corr-Id")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions && scope != ScopeChatGuest {
			if !validLocalOrigin {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden preflight origin"})
				return
			}
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		if scope == ScopeChatGuest {
			if !validHost && !d.isValidInternalGateway(r) {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden guest host"})
				return
			}
		} else if scope == ScopeLocalLS {
			if !validLocalOrigin && !d.isValidInternalGateway(r) {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden LS origin/host"})
				return
			}
		} else if scope == ScopeLocalAdmin && !d.isAuthorizedLocal(r) && !(isAPICompatPath(cleanDaemonPath(r.URL.Path)) && d.isAuthorizedCompatLocal(r)) {
			rec, _ := errlog.Log(errlog.Record{
				Source:     "go_daemon",
				Category:   "security_block",
				Phase:      "security",
				CorrID:     corrID,
				StatusCode: http.StatusForbidden,
				Reason:     "forbidden_origin_or_token",
				Path:       r.URL.Path,
				Error:      "forbidden: invalid capability token or origin",
			}, errlog.Options{})
			dlog.Debugf("corr=%s security_block path=%s errorId=%s", corrID, r.URL.Path, rec.ErrorID)
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"error":   "forbidden: invalid capability token or origin",
				"errorId": rec.ErrorID,
				"corrId":  corrID,
			})
			return
		}
		c.Next()
	}
}

func (d *DaemonServer) buildGinHandler() http.Handler {
	mux := http.NewServeMux()
	d.registerControlRoutes(mux)
	d.registerProviderRoutes(mux)
	d.registerUsageAndExpRoutes(mux)
	d.registerShareAndUpdaterRoutes(mux)
	d.registerTurboRoutes(mux)
	d.registerTurboModelRoutes(mux)
	mux.HandleFunc("/v1/chat/completions", d.handleOpenAICompatStream)
	mux.HandleFunc("/v1/responses", d.handleOpenAICompatStream)
	mux.HandleFunc("/v1/messages", d.handleAnthropicCompatStream)
	mux.HandleFunc("/v1/models", d.handleOpenAICompatModels)
	mux.HandleFunc("/GetAvailableModels", d.handleGetAvailableModelsGRPC)
	mux.HandleFunc("/devui/", d.handleDevUI)

	r := gin.New()
	r.Use(gin.Recovery(), d.aclMiddleware())

	healthFn := func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok", "engine": "antigravity-turbo-go", "port": d.port})
	}
	r.GET("/health", healthFn)
	r.GET("/healthz", healthFn)

	authHandler := func(c *gin.Context) {
		if d.shareSrv != nil {
			d.shareSrv.HandleAuthLogin(c.Writer, c.Request)
			return
		}
		c.JSON(http.StatusNotFound, gin.H{"error": "share disabled"})
	}
	r.Any("/_auth/*filepath", authHandler)

	shareForward := func(c *gin.Context) {
		if d.shareHandler != nil {
			d.shareHandler.ServeHTTP(c.Writer, c.Request)
			return
		}
		c.JSON(http.StatusNotFound, gin.H{"error": "share disabled"})
	}
	r.Any("/_suite/*filepath", func(c *gin.Context) {
		if d.shareSrv != nil && d.shareSrv.ServeSuiteAsset(c.Writer, c.Request, sharegw.ShareEntry{}, false) {
			return
		}
		if d.shareHandler != nil && d.shareHandler != d.shareSrv {
			d.shareHandler.ServeHTTP(c.Writer, c.Request)
			return
		}
		c.JSON(http.StatusNotFound, gin.H{"error": "suite asset not found"})
	})
	r.Any("/s/*filepath", shareForward)
	r.GET("/s", shareForward)
	r.Any("/connect-websocket", shareForward)

	r.NoRoute(func(c *gin.Context) {
		c.Status(http.StatusOK)
		reqPath := c.Request.URL.Path
		if strings.HasPrefix(reqPath, "/api/") || strings.HasPrefix(reqPath, "/v1/") || reqPath == "/ui_bundle.js" || reqPath == "/GetAvailableModels" || strings.HasPrefix(reqPath, "/devui") {
			mux.ServeHTTP(c.Writer, c.Request)
			return
		}
		if isAiCodeGRPCPath(reqPath) {
			d.handleAiCodeGRPC(c.Writer, c.Request)
			return
		}
		if strings.HasPrefix(reqPath, "/gemini-native/") || reqPath == "/gemini-native" {
			d.handleGeminiNative(c.Writer, c.Request)
			return
		}
		if isCloudCodeLSPath(reqPath) {
			d.handleCloudCodeRPC(c.Writer, c.Request)
			return
		}
		if isDevUIPath(reqPath) {
			d.handleDevUI(c.Writer, c.Request)
			return
		}
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
	})
	return r
}

func isAPICompatPath(p string) bool {
	switch strings.TrimRight(p, "/") {
	case "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/models":
		return true
	default:
		return false
	}
}

// isAuthorizedCompatLocal permits OpenAI/Anthropic SDK clients on loopback to authenticate
// against /v1/* compat routes using Authorization: Bearer <session_token> or x-api-key: <session_token>.
func (d *DaemonServer) isAuthorizedCompatLocal(r *http.Request) bool {
	if r.Host != "" && !isLoopbackHost(r.Host) {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		return false
	}
	if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" && !isAllowedLocalOrigin(orig) {
		return false
	}
	if strings.TrimSpace(r.Header.Get("X-Agy-Remote-Gateway")) == "1" {
		return d.isValidInternalGateway(r)
	}
	if d.token == "" {
		return false
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		tok := strings.TrimSpace(auth[7:])
		if len(tok) == len(d.token) && subtle.ConstantTimeCompare([]byte(tok), []byte(d.token)) == 1 {
			return true
		}
	}
	if key := strings.TrimSpace(r.Header.Get("x-api-key")); key != "" {
		if len(key) == len(d.token) && subtle.ConstantTimeCompare([]byte(key), []byte(d.token)) == 1 {
			return true
		}
	}
	return false
}
