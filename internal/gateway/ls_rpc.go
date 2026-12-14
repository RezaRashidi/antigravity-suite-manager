package gateway

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type lsRuntimeInfo struct {
	Port int
	CSRF string
}

var (
	lsHTTPClientMu sync.Mutex
	lsHTTPClient   *http.Client
	lsProtoCache   sync.Map
)

func getLSHTTPClient() *http.Client {
	lsHTTPClientMu.Lock()
	defer lsHTTPClientMu.Unlock()
	if lsHTTPClient == nil {
		lsHTTPClient = &http.Client{
			Timeout: 20 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, // local loopback LS uses self-signed cert
			},
		}
	}
	return lsHTTPClient
}

func discoverLocalLS() lsRuntimeInfo {
	if ep, ok := paths.DiscoverLSRuntime(); ok && ep.Port > 0 && ep.CSRFToken != "" {
		return lsRuntimeInfo{Port: ep.Port, CSRF: ep.CSRFToken}
	}
	if runtime.GOOS != "linux" {
		return lsRuntimeInfo{}
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return lsRuntimeInfo{}
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(ent.Name()); err != nil {
			continue
		}
		raw, err := os.ReadFile(filepath.Join("/proc", ent.Name(), "cmdline"))
		if err != nil || !bytes.Contains(raw, []byte("language_server")) || !bytes.Contains(raw, []byte("--csrf_token")) {
			continue
		}
		parts := bytes.Split(raw, []byte{0})
		var csrf string
		var port int
		for i := 0; i < len(parts); i++ {
			arg := string(parts[i])
			switch {
			case arg == "--csrf_token" && i+1 < len(parts):
				csrf = string(parts[i+1])
			case strings.HasPrefix(arg, "--csrf_token="):
				csrf = strings.TrimPrefix(arg, "--csrf_token=")
			case (arg == "--server_port" || arg == "--random_port" || arg == "--http_server_port") && i+1 < len(parts):
				if p, err := strconv.Atoi(string(parts[i+1])); err == nil && p > 0 {
					port = p
				}
			}
		}
		if csrf != "" && port > 0 {
			return lsRuntimeInfo{Port: port, CSRF: csrf}
		}
	}
	return lsRuntimeInfo{}
}

func callLSGetAvailableModels(ctx context.Context, ls lsRuntimeInfo) bool {
	if ls.Port <= 0 || ls.CSRF == "" {
		return false
	}
	cli := getLSHTTPClient()
	initial := "https"
	if v, ok := lsProtoCache.Load(ls.Port); ok {
		if s, ok := v.(string); ok && (s == "http" || s == "https") {
			initial = s
		}
	}
	schemes := []string{initial}
	if initial == "https" {
		schemes = append(schemes, "http")
	} else {
		schemes = append(schemes, "https")
	}
	for _, scheme := range schemes {
		u := fmt.Sprintf("%s://127.0.0.1:%d/exa.language_server_pb.LanguageServerService/GetAvailableModels", scheme, ls.Port)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, strings.NewReader(`{"forceRefresh":true}`))
		if err != nil {
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Connect-Protocol-Version", "1")
		req.Header.Set("x-codeium-csrf-token", ls.CSRF)
		resp, err := cli.Do(req)
		if err != nil {
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 256*1024))
		_ = resp.Body.Close()
		lsProtoCache.Store(ls.Port, scheme)
		return resp.StatusCode >= 200 && resp.StatusCode < 300
	}
	return false
}

func (d *DaemonServer) refreshLSModelsAsync() bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return false
	}
	ls := discoverLocalLS()
	if ls.Port <= 0 || ls.CSRF == "" {
		return false
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 4500*time.Millisecond)
		defer cancel()
		_ = callLSGetAvailableModels(ctx, ls)
	}()
	return true
}

func (d *DaemonServer) refreshLSModelsSync(parent context.Context) bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return false
	}
	ls := discoverLocalLS()
	if ls.Port <= 0 || ls.CSRF == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(parent, 2500*time.Millisecond)
	defer cancel()
	return callLSGetAvailableModels(ctx, ls)
}
