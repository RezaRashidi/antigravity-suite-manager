package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"encoding/binary"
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
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxTransportPool = 64

type transportEntry struct {
	key       string
	transport *http.Transport
	lastUsed  time.Time
}

type transportPool struct {
	mu                   sync.Mutex
	entries              map[string]*transportEntry
	order                []string
	allowInsecureTestTLS bool
}

func newTransportPool(allowInsecureTestTLS bool) *transportPool {
	return &transportPool{
		entries:              make(map[string]*transportEntry),
		allowInsecureTestTLS: allowInsecureTestTLS,
	}
}

func (p *transportPool) get(accountKey, proxyRaw string) (*http.Transport, error) {
	acct := strings.ToLower(strings.TrimSpace(accountKey))
	if acct == "" {
		acct = "default"
	}
	px := strings.TrimSpace(proxyRaw)
	poolKey := acct + "|" + px

	p.mu.Lock()
	defer p.mu.Unlock()

	if ent, ok := p.entries[poolKey]; ok {
		ent.lastUsed = time.Now()
		return ent.transport, nil
	}

	tr, err := buildTransport(px, p.allowInsecureTestTLS)
	if err != nil {
		return nil, err
	}

	if len(p.entries) >= maxTransportPool {
		oldestIdx := 0
		oldestTime := time.Now().Add(24 * time.Hour)
		for i, k := range p.order {
			if e, exists := p.entries[k]; exists && e.lastUsed.Before(oldestTime) {
				oldestTime = e.lastUsed
				oldestIdx = i
			}
		}
		evictKey := p.order[oldestIdx]
		if old := p.entries[evictKey]; old != nil {
			old.transport.CloseIdleConnections()
			delete(p.entries, evictKey)
		}
		p.order = append(p.order[:oldestIdx], p.order[oldestIdx+1:]...)
	}

	p.entries[poolKey] = &transportEntry{
		key:       poolKey,
		transport: tr,
		lastUsed:  time.Now(),
	}
	p.order = append(p.order, poolKey)
	return tr, nil
}

func (p *transportPool) reset(accountKey string) {
	acct := strings.ToLower(strings.TrimSpace(accountKey))
	p.mu.Lock()
	defer p.mu.Unlock()

	if acct == "" {
		for k, ent := range p.entries {
			ent.transport.CloseIdleConnections()
			delete(p.entries, k)
		}
		p.order = nil
		return
	}

	prefix := acct + "|"
	var kept []string
	for _, k := range p.order {
		if strings.HasPrefix(k, prefix) {
			if ent := p.entries[k]; ent != nil {
				ent.transport.CloseIdleConnections()
			}
			delete(p.entries, k)
		} else {
			kept = append(kept, k)
		}
	}
	p.order = kept
}

func buildTransport(proxyRaw string, allowInsecureTestTLS bool) (*http.Transport, error) {
	baseDialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	tr := &http.Transport{
		DialContext:           baseDialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
	}
	if allowInsecureTestTLS {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}

	if proxyRaw == "" || strings.EqualFold(proxyRaw, "direct") || strings.EqualFold(proxyRaw, "tun") {
		return tr, nil
	}

	u, err := url.Parse(proxyRaw)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid proxy url: %s", proxyRaw)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "http" || scheme == "https" {
		tr.Proxy = http.ProxyURL(u)
		return tr, nil
	}
	if scheme == "socks5" || scheme == "socks5h" || scheme == "socks" {
		tr.Proxy = nil
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return socks5DialContext(ctx, baseDialer, u, addr)
		}
		return tr, nil
	}
	return nil, fmt.Errorf("unsupported proxy scheme: %s", scheme)
}

func socks5DialContext(ctx context.Context, dialer *net.Dialer, proxyURL *url.URL, targetAddr string) (net.Conn, error) {
	proxyHost := proxyURL.Hostname()
	proxyPort := proxyURL.Port()
	if proxyPort == "" {
		proxyPort = "1080"
	}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(proxyHost, proxyPort))
	if err != nil {
		return nil, err
	}

	cleanupOnErr := func(e error) (net.Conn, error) {
		_ = conn.Close()
		return nil, e
	}

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
		defer func() { _ = conn.SetDeadline(time.Time{}) }()
	} else {
		_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
		defer func() { _ = conn.SetDeadline(time.Time{}) }()
	}

	hasUser := proxyURL.User != nil && proxyURL.User.Username() != ""
	var greet []byte
	if hasUser {
		greet = []byte{0x05, 0x02, 0x00, 0x02}
	} else {
		greet = []byte{0x05, 0x01, 0x00}
	}
	if _, err := conn.Write(greet); err != nil {
		return cleanupOnErr(err)
	}

	methodResp := make([]byte, 2)
	if _, err := io.ReadFull(conn, methodResp); err != nil {
		return cleanupOnErr(err)
	}
	if methodResp[0] != 0x05 {
		return cleanupOnErr(errors.New("socks5 invalid version"))
	}

	switch methodResp[1] {
	case 0x00:
		// no auth
	case 0x02:
		if proxyURL.User == nil {
			return cleanupOnErr(errors.New("socks5 auth required"))
		}
		user := proxyURL.User.Username()
		pass, _ := proxyURL.User.Password()
		if len(user) > 255 || len(pass) > 255 {
			return cleanupOnErr(errors.New("socks5 credentials too long"))
		}
		authBuf := make([]byte, 0, 3+len(user)+len(pass))
		authBuf = append(authBuf, 0x01, byte(len(user)))
		authBuf = append(authBuf, user...)
		authBuf = append(authBuf, byte(len(pass)))
		authBuf = append(authBuf, pass...)
		if _, err := conn.Write(authBuf); err != nil {
			return cleanupOnErr(err)
		}
		authResp := make([]byte, 2)
		if _, err := io.ReadFull(conn, authResp); err != nil {
			return cleanupOnErr(err)
		}
		if authResp[1] != 0x00 {
			return cleanupOnErr(errors.New("socks5 authentication failed"))
		}
	default:
		return cleanupOnErr(fmt.Errorf("socks5 unsupported auth method: %d", methodResp[1]))
	}

	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil {
		return cleanupOnErr(err)
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return cleanupOnErr(fmt.Errorf("socks5 invalid port: %s", portStr))
	}

	reqBuf := make([]byte, 0, 7+len(host))
	reqBuf = append(reqBuf, 0x05, 0x01, 0x00)
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			reqBuf = append(reqBuf, 0x01)
			reqBuf = append(reqBuf, ip4...)
		} else {
			reqBuf = append(reqBuf, 0x04)
			reqBuf = append(reqBuf, ip.To16()...)
		}
	} else {
		if len(host) > 255 {
			return cleanupOnErr(errors.New("socks5 hostname too long"))
		}
		reqBuf = append(reqBuf, 0x03, byte(len(host)))
		reqBuf = append(reqBuf, host...)
	}
	portBytes := make([]byte, 2)
	binary.BigEndian.PutUint16(portBytes, uint16(portNum))
	reqBuf = append(reqBuf, portBytes...)

	if _, err := conn.Write(reqBuf); err != nil {
		return cleanupOnErr(err)
	}

	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		return cleanupOnErr(err)
	}
	if hdr[0] != 0x05 || hdr[1] != 0x00 {
		return cleanupOnErr(fmt.Errorf("socks5 connect failed code=%d", hdr[1]))
	}

	var tailLen int
	switch hdr[3] {
	case 0x01:
		tailLen = 4 + 2
	case 0x04:
		tailLen = 16 + 2
	case 0x03:
		lenBuf := make([]byte, 1)
		if _, err := io.ReadFull(conn, lenBuf); err != nil {
			return cleanupOnErr(err)
		}
		tailLen = int(lenBuf[0]) + 2
	default:
		return cleanupOnErr(fmt.Errorf("socks5 unknown address type %d", hdr[3]))
	}
	if tailLen > 0 {
		discard := make([]byte, tailLen)
		if _, err := io.ReadFull(conn, discard); err != nil {
			return cleanupOnErr(err)
		}
	}
	return conn, nil
}

func isLoopbackTargetHost(hostPort string) bool {
	hostOnly := strings.TrimSpace(strings.ToLower(hostPort))
	if strings.Contains(hostOnly, ":") {
		if parsedHost, _, err := net.SplitHostPort(hostOnly); err == nil {
			hostOnly = parsedHost
		} else {
			return false
		}
	}
	hostOnly = strings.Trim(hostOnly, "[]")
	return hostOnly == "127.0.0.1" || hostOnly == "localhost" || hostOnly == "::1"
}

func isAllowedTargetHost(hostPort string, allowTestHosts bool) bool {
	h := strings.ToLower(strings.TrimSpace(hostPort))
	if h == "" {
		return false
	}
	hostOnly := h
	if strings.Contains(h, ":") {
		parsedHost, _, err := net.SplitHostPort(h)
		if err != nil {
			return false
		}
		hostOnly = parsedHost
	}
	hostOnly = strings.Trim(hostOnly, "[]")
	if strings.HasSuffix(hostOnly, ".googleapis.com") || hostOnly == "googleapis.com" {
		return true
	}
	return allowTestHosts && (hostOnly == "127.0.0.1" || hostOnly == "localhost" || hostOnly == "::1")
}

var hopByHopHeaders = map[string]bool{
	"connection": true, "keep-alive": true, "proxy-authenticate": true, "proxy-authorization": true,
	"proxy-connection": true, "te": true, "trailer": true, "transfer-encoding": true, "upgrade": true,
}

func randomHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func newEgressHandler(pool *transportPool, authToken string, allowTest bool) http.Handler {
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
		} else if !allowTest || !isLoopbackTargetHost(targetHost) {
			http.Error(w, "plain http forbidden for non-loopback target host", http.StatusForbidden)
			return
		}

		tr, err := pool.get(r.Header.Get("X-Agy-Account-Key"), r.Header.Get("X-Agy-Proxy-Url"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		targetURL := &url.URL{Scheme: targetScheme, Host: targetHost, Path: r.URL.Path, RawQuery: r.URL.RawQuery}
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
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			if hopByHopHeaders[strings.ToLower(k)] {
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

func main() {
	tokenFlag := flag.String("token", "", "shared loopback auth token")
	allowTestFlag := flag.Bool("allow-test-hosts", false, "allow 127.0.0.1/localhost targets (tests only)")
	flag.Parse()

	authToken := strings.TrimSpace(*tokenFlag)
	if authToken == "" {
		authToken = randomHexToken(24)
	}
	allowTest := *allowTestFlag || os.Getenv("ANTIGRAVITY_GO_EGRESS_ALLOW_TEST") == "1"
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
		os.Exit(1)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{Handler: newEgressHandler(newTransportPool(allowTest), authToken, allowTest), ReadHeaderTimeout: 30 * time.Second}
	readyPayload, _ := json.Marshal(map[string]any{"port": port, "token": authToken})
	bw := bufio.NewWriter(os.Stdout)
	_, _ = bw.Write(readyPayload)
	_ = bw.WriteByte('\n')
	_ = bw.Flush()
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		os.Exit(0)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "serve error: %v\n", err)
		os.Exit(1)
	}
}
