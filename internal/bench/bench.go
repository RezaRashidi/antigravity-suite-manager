// Package bench measures IPv4/IPv6 DNS, DoH, TCP, and TLS handshake performance against Cloud Code endpoints.
package bench

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// DefaultHosts lists primary Google Cloud Code backend hosts benchmarked by the CLI/GUI.
var DefaultHosts = []string{"daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"}

// NetworkMetric summarizes DNS, DoH, TCP, and TLS diagnostics for one target host.
type NetworkMetric struct {
	Host           string   `json:"host"`
	ProxyUsed      string   `json:"proxyUsed,omitempty"`
	DNSIPv4Ms      *float64 `json:"dnsIpv4Ms"`
	DNSIPv6Ms      *float64 `json:"dnsIpv6Ms"`
	DoHMs          *float64 `json:"dohMs"`
	ResolvedIP     string   `json:"resolvedIp,omitempty"`
	RealIP         string   `json:"realIp,omitempty"`
	TCPIPv4Ms      *float64 `json:"tcpIpv4Ms"`
	TCPIPv6Ms      *float64 `json:"tcpIpv6Ms"`
	FakeIPDetected bool     `json:"fakeIpDetected"`
	IPv6Blackhole  bool     `json:"ipv6Blackhole"`
	TLSHandshakeMs *float64 `json:"tlsHandshakeMs"`
	NegotiatedALPN string   `json:"negotiatedAlpn,omitempty"`
	TLSError       string   `json:"tlsError,omitempty"`
}

func roundMs(d time.Duration) *float64 {
	v := float64(int64(d.Seconds()*100000+0.5)) / 100.0
	return &v
}

// ResolveHostIP measures DNS lookup latency for network ("ip4" or "ip6").
func ResolveHostIP(ctx context.Context, network, host string) (*float64, string) {
	tCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	start := time.Now()
	addrs, err := net.DefaultResolver.LookupNetIP(tCtx, network, host)
	if err != nil || len(addrs) == 0 {
		return nil, ""
	}
	return roundMs(time.Since(start)), addrs[0].String()
}

// MeasureTCP dials addr:port over "tcp4" or "tcp6" and measures RTT in milliseconds.
func MeasureTCP(ctx context.Context, network, ip string, port int) (*float64, error) {
	if ip == "" {
		return nil, nil
	}
	tCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	target := net.JoinHostPort(ip, fmt.Sprintf("%d", port))
	start := time.Now()
	c, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(tCtx, network, target)
	if err != nil {
		return nil, err
	}
	_ = c.Close()
	return roundMs(time.Since(start)), nil
}

// MeasureTLS measures TLS handshake latency + negotiated ALPN for host:port.
func MeasureTLS(ctx context.Context, host string, port int, cfg *tls.Config) (*float64, string, string) {
	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	if cfg == nil {
		cfg = &tls.Config{ServerName: host, NextProtos: []string{"h2", "http/1.1"}, MinVersion: tls.VersionTLS12}
	}
	start := time.Now()
	dialer := &tls.Dialer{
		NetDialer: &net.Dialer{Timeout: 5 * time.Second},
		Config:    cfg,
	}
	tCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := dialer.DialContext(tCtx, "tcp", addr)
	if err != nil {
		return nil, "", err.Error()
	}
	defer conn.Close()
	tlsConn, ok := conn.(*tls.Conn)
	alpn := ""
	if ok {
		alpn = tlsConn.ConnectionState().NegotiatedProtocol
	}
	return roundMs(time.Since(start)), alpn, ""
}

// IsSyntheticFakeIP reports whether ip4 is commonly returned by TUN fake-IP resolvers (198.18.x, 198.19.x, 127.x).
func IsSyntheticFakeIP(ip4 string, tcpMs *float64) bool {
	if strings.HasPrefix(ip4, "198.18.") || strings.HasPrefix(ip4, "198.19.") || strings.HasPrefix(ip4, "127.") {
		return true
	}
	return tcpMs != nil && *tcpMs < 1.0
}

func resolveDoH(ctx context.Context, client *http.Client, dohBase, host string) (*float64, string) {
	if strings.TrimSpace(dohBase) == "" {
		dohBase = "https://dns.google/resolve"
	}
	sep := "?"
	if strings.Contains(dohBase, "?") {
		sep = "&"
	}
	u := dohBase + sep + "name=" + url.QueryEscape(host) + "&type=A"
	tCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(tCtx, http.MethodGet, u, nil)
	if err != nil {
		return nil, ""
	}
	req.Header.Set("Accept", "application/dns-json")
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return nil, ""
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return nil, ""
	}
	var payload struct {
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return nil, ""
	}
	for _, a := range payload.Answer {
		if a.Type == 1 && a.Data != "" {
			return roundMs(time.Since(start)), a.Data
		}
	}
	return nil, ""
}

// BenchmarkHostWithDoH runs DNS, DoH, TCP4/6, and TLS checks against one host with injectable DoH endpoint.
func BenchmarkHostWithDoH(ctx context.Context, host, dohBase string, client *http.Client) NetworkMetric {
	if client == nil {
		client = &http.Client{Timeout: 4 * time.Second}
	}
	m := NetworkMetric{
		Host:      host,
		ProxyUsed: firstNonEmptyEnv("https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"),
	}
	var ip4, ip6 string
	m.DNSIPv4Ms, ip4 = ResolveHostIP(ctx, "ip4", host)
	m.DNSIPv6Ms, ip6 = ResolveHostIP(ctx, "ip6", host)
	m.DoHMs, m.RealIP = resolveDoH(ctx, client, dohBase, host)
	m.ResolvedIP = ip4
	if ip4 != "" {
		m.TCPIPv4Ms, _ = MeasureTCP(ctx, "tcp4", ip4, 443)
		m.FakeIPDetected = IsSyntheticFakeIP(ip4, m.TCPIPv4Ms)
	}
	if ip6 != "" {
		ms, err := MeasureTCP(ctx, "tcp6", ip6, 443)
		m.TCPIPv6Ms = ms
		if ms == nil && err != nil {
			m.IPv6Blackhole = true
		}
	}
	m.TLSHandshakeMs, m.NegotiatedALPN, m.TLSError = MeasureTLS(ctx, host, 443, nil)
	return m
}

// BenchmarkHost runs DNS, DoH, TCP4/6, and TLS checks against one host using Google DoH.
func BenchmarkHost(ctx context.Context, host string, client *http.Client) NetworkMetric {
	return BenchmarkHostWithDoH(ctx, host, "", client)
}

// RunNetworkBenchmark evaluates all given hosts (defaulting to DefaultHosts when empty).
func RunNetworkBenchmark(ctx context.Context, hosts []string) []NetworkMetric {
	if len(hosts) == 0 {
		hosts = DefaultHosts
	}
	client := &http.Client{Timeout: 4 * time.Second}
	out := make([]NetworkMetric, 0, len(hosts))
	for _, h := range hosts {
		out = append(out, BenchmarkHost(ctx, h, client))
	}
	return out
}

func firstNonEmptyEnv(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}
