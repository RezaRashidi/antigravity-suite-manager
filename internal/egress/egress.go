// Package egress provides the transparent HTTP/2 loopback forwarder with per-account proxy pooling.
package egress

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func extractHostOnly(hostPort string) (string, bool) {
	h := strings.ToLower(strings.TrimSpace(hostPort))
	if h == "" {
		return "", false
	}
	if strings.HasPrefix(h, "[") {
		if strings.HasSuffix(h, "]") {
			return strings.Trim(h, "[]"), true
		}
		parsedHost, _, err := net.SplitHostPort(h)
		if err != nil {
			return "", false
		}
		return strings.Trim(parsedHost, "[]"), true
	}
	if net.ParseIP(h) != nil {
		return h, true
	}
	if strings.Contains(h, ":") {
		parsedHost, _, err := net.SplitHostPort(h)
		if err != nil {
			return "", false
		}
		return strings.Trim(parsedHost, "[]"), true
	}
	return h, true
}

func isLoopbackHostPort(hostPort string) bool {
	hostOnly, ok := extractHostOnly(hostPort)
	if !ok {
		return false
	}
	return hostOnly == "127.0.0.1" || hostOnly == "localhost" || hostOnly == "::1"
}

func isAllowedTargetHost(hostPort string, allowTestHosts bool) bool {
	hostOnly, ok := extractHostOnly(hostPort)
	if !ok || hostOnly == "" {
		return false
	}
	if strings.HasSuffix(hostOnly, ".googleapis.com") || hostOnly == "googleapis.com" {
		return true
	}
	if allowTestHosts && (hostOnly == "127.0.0.1" || hostOnly == "localhost" || hostOnly == "::1") {
		return true
	}
	return false
}

var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"proxy-connection":    true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

func randomHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// RunMain executes the transparent HTTP/2 egress forwarder CLI loop.
func RunMain(args []string) int {
	fs := flag.NewFlagSet("egress", flag.ContinueOnError)
	tokenFlag := fs.String("token", "", "shared loopback auth token")
	allowTestFlag := fs.Bool("allow-test-hosts", false, "allow 127.0.0.1/localhost targets (tests only)")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	authToken := strings.TrimSpace(*tokenFlag)
	if authToken == "" {
		authToken = randomHexToken(24)
	}
	allowTest := *allowTestFlag || os.Getenv("ANTIGRAVITY_GO_EGRESS_ALLOW_TEST") == "1"

	pool := newTransportPool(allowTest)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
		return 1
	}
	port := ln.Addr().(*net.TCPAddr).Port

	handler := newEgressHandler(authToken, allowTest, pool)

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
	}

	readyPayload, _ := json.Marshal(map[string]any{
		"port":  port,
		"token": authToken,
	})
	bw := bufio.NewWriter(os.Stdout)
	_, _ = bw.Write(readyPayload)
	_ = bw.WriteByte('\n')
	_ = bw.Flush()

	// Exit cleanly when parent Node process closes stdin pipe or terminates.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		os.Exit(0)
	}()

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "serve error: %v\n", err)
		return 1
	}
	return 0
}

func newEgressHandler(authToken string, allowTest bool, pool *transportPool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken := r.Header.Get("X-Agy-Egress-Token")
		if len(gotToken) != len(authToken) || subtle.ConstantTimeCompare([]byte(gotToken), []byte(authToken)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		if r.URL.Path == "/_egress/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		if r.URL.Path == "/_egress/reset" {
			pool.reset(r.Header.Get("X-Agy-Account-Key"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}

		targetHost := strings.TrimSpace(r.Header.Get("X-Agy-Target-Host"))
		if targetHost == "" {
			targetHost = "daily-cloudcode-pa.googleapis.com"
		}
		if !isAllowedTargetHost(targetHost, allowTest) {
			http.Error(w, "forbidden target host", http.StatusForbidden)
			return
		}

		targetScheme := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Agy-Target-Scheme")))
		if targetScheme != "http" {
			targetScheme = "https"
		} else if !allowTest || !isLoopbackHostPort(targetHost) {
			http.Error(w, "plain http forbidden for non-loopback target host", http.StatusForbidden)
			return
		}

		accountKey := r.Header.Get("X-Agy-Account-Key")
		proxyRaw := r.Header.Get("X-Agy-Proxy-Url")

		tr, err := pool.getForTarget(accountKey, proxyRaw, isLoopbackHostPort(targetHost))
		if err != nil {
			http.Error(w, netprobe.RedactProxyURL(err.Error()), http.StatusBadGateway)
			return
		}

		targetURL := &url.URL{
			Scheme:   targetScheme,
			Host:     targetHost,
			Path:     r.URL.Path,
			RawPath:  r.URL.RawPath,
			RawQuery: r.URL.RawQuery,
		}

		var bodyReader io.Reader
		if r.Body != nil && r.ContentLength != 0 {
			bodyReader = r.Body
		}
		upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL.String(), bodyReader)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.ContentLength > 0 {
			upReq.ContentLength = r.ContentLength
		}

		for k, vals := range r.Header {
			lk := strings.ToLower(k)
			if strings.HasPrefix(lk, "x-agy-") || hopByHopHeaders[lk] || lk == "host" || lk == "content-length" {
				continue
			}
			for _, v := range vals {
				upReq.Header.Add(k, v)
			}
		}

		resp, err := tr.RoundTrip(upReq)
		if err != nil {
			http.Error(w, netprobe.RedactProxyURL(err.Error()), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()

		for k, vals := range resp.Header {
			lk := strings.ToLower(k)
			if hopByHopHeaders[lk] {
				continue
			}
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)

		flusher, hasFlusher := w.(http.Flusher)
		if hasFlusher {
			flusher.Flush()
		}
		buf := make([]byte, 32*1024)
		for {
			n, readErr := resp.Body.Read(buf)
			if n > 0 {
				if _, writeErr := w.Write(buf[:n]); writeErr != nil {
					break
				}
				if hasFlusher {
					flusher.Flush()
				}
			}
			if readErr != nil {
				break
			}
		}
	})
}
