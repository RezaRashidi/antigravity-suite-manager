package gateway

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"
)

func TestAiCodeGRPCBidiStreamAndTrailers(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// Upstream HTTPS+HTTP/2 gRPC server simulating aicode.googleapis.com:443
	up := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/google.gca.aicode.v1alpha1.JetskiRemoteAgentProxyService/StreamVoice" {
			http.Error(w, "unexpected path: "+r.URL.Path, http.StatusNotFound)
			return
		}
		if r.ProtoMajor != 2 {
			http.Error(w, "expected upstream HTTP/2", http.StatusHTTPVersionNotSupported)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		buf := make([]byte, 256)
		for {
			n, err := r.Body.Read(buf)
			if n > 0 {
				_, _ = w.Write([]byte("ECHO:" + string(buf[:n])))
				if flusher != nil {
					flusher.Flush()
				}
			}
			if err != nil {
				break
			}
		}
		w.Header().Set("Grpc-Status", "0")
		w.Header().Set("Grpc-Message", "ok")
	}))
	up.EnableHTTP2 = true
	up.StartTLS()
	defer up.Close()

	if got := RouteScope("/google.gca.aicode.v1alpha1.JetskiRemoteAgentProxyService/StreamVoice"); got != ScopeLocalLS {
		t.Fatalf("RouteScope(aicode gRPC) = %q, want %q", got, ScopeLocalLS)
	}

	d := NewDaemonServer(DaemonOptions{
		HTTPClient:     up.Client(),
		UpstreamOrigin: up.URL,
	})

	// Local daemon server wrapped with h2c just like DaemonServer.Start
	localSrv := httptest.NewServer(h2c.NewHandler(d.Handler(), &http2.Server{}))
	defer localSrv.Close()

	// Replace 127.0.0.1 with localhost in URL to mirror AICODE_ENDPOINT_URL behavior
	targetURL := strings.Replace(localSrv.URL, "127.0.0.1", "localhost", 1) + "/google.gca.aicode.v1alpha1.JetskiRemoteAgentProxyService/StreamVoice"

	h2Client := &http.Client{
		Transport: &http2.Transport{
			AllowHTTP: true,
			DialTLSContext: func(ctx context.Context, network, addr string, _ *tls.Config) (net.Conn, error) {
				return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, network, addr)
			},
		},
	}

	pr, pw := io.Pipe()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, targetURL, pr)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("Authorization", "Bearer test-token")

	respCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)
	go func() {
		resp, err := h2Client.Do(req)
		if err != nil {
			errCh <- err
			return
		}
		respCh <- resp
	}()

	// Write first bidi chunk BEFORE closing writer; prove duplex exchange completes before END_STREAM
	if _, err := pw.Write([]byte("chunk1|")); err != nil {
		t.Fatalf("pipe write 1: %v", err)
	}

	var resp *http.Response
	select {
	case resp = <-respCh:
	case err := <-errCh:
		t.Fatalf("h2Client.Do failed: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bidi response headers before END_STREAM")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if resp.ProtoMajor != 2 {
		t.Fatalf("response ProtoMajor = %d, want 2", resp.ProtoMajor)
	}

	readBuf := make([]byte, 256)
	n, err := resp.Body.Read(readBuf)
	if err != nil && err != io.EOF {
		t.Fatalf("read chunk1: %v", err)
	}
	if !strings.Contains(string(readBuf[:n]), "ECHO:chunk1|") {
		t.Fatalf("unexpected chunk1 response: %q", string(readBuf[:n]))
	}

	if _, err := pw.Write([]byte("chunk2")); err != nil {
		t.Fatalf("pipe write 2: %v", err)
	}
	_ = pw.Close()

	rest, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll rest: %v", err)
	}
	if !strings.Contains(string(rest), "ECHO:chunk2") {
		t.Fatalf("unexpected chunk2 response: %q", string(rest))
	}
	if got := resp.Trailer.Get("Grpc-Status"); got != "0" {
		t.Fatalf("Trailer Grpc-Status = %q, want 0", got)
	}
	if got := resp.Trailer.Get("Grpc-Message"); got != "ok" {
		t.Fatalf("Trailer Grpc-Message = %q, want ok", got)
	}
}

func TestDualStackTLSMuxForVoiceChat(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	home := t.TempDir()
	cfgDir := filepath.Join(home, ".config", "antigravity")
	t.Setenv("HOME", home)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("SSL_CERT_FILE", "")

	up := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent" &&
			r.URL.Path != "/google.cloud.businessaicode.v1beta.ManagementService/FetchConfig" {
			http.Error(w, "unexpected path: "+r.URL.Path, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "TLS_OK:"+r.URL.Path)
		w.Header().Set("Grpc-Status", "0")
	}))
	up.EnableHTTP2 = true
	up.StartTLS()
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{
		HTTPClient:     up.Client(),
		UpstreamOrigin: up.URL,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	baseURL, err := d.Start(ctx)
	if err != nil {
		t.Fatalf("DaemonServer.Start: %v", err)
	}

	// Verify persistent loopback CA & combined bundle permissions
	caPath := filepath.Join(cfgDir, "local_ca.pem")
	keyPath := filepath.Join(cfgDir, "local_ca_key.pem")
	bundlePath := filepath.Join(cfgDir, "local_ca_bundle.pem")
	keyInfo, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("local_ca_key.pem missing: %v", err)
	}
	if runtime.GOOS != "windows" && keyInfo.Mode().Perm() != 0o600 {
		t.Fatalf("local_ca_key.pem invalid perms: err=%v info=%v", err, keyInfo)
	}
	if _, err := os.Stat(caPath); err != nil {
		t.Fatalf("local_ca.pem missing: %v", err)
	}
	bundleBytes, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatalf("read local_ca_bundle.pem: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(bundleBytes) {
		t.Fatalf("failed parsing CAs from local_ca_bundle.pem")
	}

	// 1. Plaintext HTTP/1.1 health check works on baseURL (http://127.0.0.1:<port>)
	hResp, err := http.Get(baseURL + "/health")
	if err != nil {
		t.Fatalf("plain HTTP /health failed: %v", err)
	}
	_ = hResp.Body.Close()
	if hResp.StatusCode != http.StatusOK {
		t.Fatalf("plain /health status=%d, want 200", hResp.StatusCode)
	}

	// 2. Strict TLS verification (InsecureSkipVerify=false) via local_ca_bundle.pem works
	// for both google.gca.aicode.* (live transcriber) and google.cloud.businessaicode.*
	tlsBase := strings.Replace(baseURL, "http://127.0.0.1:", "https://localhost:", 1)
	tlsH2Client := &http.Client{
		Transport: &http2.Transport{
			TLSClientConfig: &tls.Config{
				RootCAs:            pool,
				InsecureSkipVerify: false,
			},
		},
	}
	for _, rpcPath := range []string{
		"/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent",
		"/google.cloud.businessaicode.v1beta.ManagementService/FetchConfig",
	} {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, tlsBase+rpcPath, strings.NewReader("frame"))
		if err != nil {
			t.Fatalf("NewRequest TLS %s: %v", rpcPath, err)
		}
		req.Header.Set("Content-Type", "application/grpc")

		gResp, err := tlsH2Client.Do(req)
		if err != nil {
			t.Fatalf("strict TLS HTTP/2 gRPC failed for %s: %v", rpcPath, err)
		}
		body, _ := io.ReadAll(gResp.Body)
		_ = gResp.Body.Close()
		want := "TLS_OK:" + rpcPath
		if gResp.StatusCode != http.StatusOK || gResp.ProtoMajor != 2 || string(body) != want {
			t.Fatalf("unexpected TLS gRPC response for %s: status=%d proto=%d body=%q", rpcPath, gResp.StatusCode, gResp.ProtoMajor, body)
		}
		if got := gResp.Trailer.Get("Grpc-Status"); got != "0" {
			t.Fatalf("TLS Trailer Grpc-Status = %q for %s, want 0", got, rpcPath)
		}
	}
}
