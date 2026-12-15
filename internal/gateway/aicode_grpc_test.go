package gateway

import (
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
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
