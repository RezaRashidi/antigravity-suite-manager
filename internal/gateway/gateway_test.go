package gateway

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type mockClock struct {
	now atomic.Int64
}

func (c *mockClock) Now() time.Time { return time.Unix(0, c.now.Load()) }
func (c *mockClock) Advance(d time.Duration) {
	c.now.Add(int64(d))
}

func TestStreamSSEHandlesGzipAndBrokenUTF8Cleanly(t *testing.T) {
	// Emits a gzipped SSE stream where multi-byte Persian UTF-8 bytes work cleanly and trailing usage + finishReason arrive intact.
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	sse := "data: {\"choices\":[{\"delta\":{\"content\":\"سلام \"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"دنیا\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n" +
		"data: [DONE]\n\n"
	_, _ = gw.Write([]byte(sse))
	_ = gw.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(buf.Bytes())
	}))
	defer srv.Close()

	adapter := &OpenAIAdapter{Client: srv.Client(), Name: "openai"}
	var gotText strings.Builder
	var gotFinish string
	usage, err := adapter.StreamGenerate(
		context.Background(),
		AccountRef{ID: "a1", Provider: "openai", BaseURL: srv.URL, APIKey: "sk-test"},
		GenerateRequest{Model: "gpt-4o", Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "hi"}}}}},
		func(ch StreamChunk) error {
			gotText.WriteString(ch.Text)
			if ch.FinishReason != "" {
				gotFinish = ch.FinishReason
			}
			return nil
		},
	)
	if err != nil {
		t.Fatalf("StreamGenerate failed: %v", err)
	}
	if gotText.String() != "سلام دنیا" || gotFinish != "STOP" || usage.InputTokens != 10 || usage.OutputTokens != 5 {
		t.Fatalf("unexpected stream result text=%q finish=%q usage=%+v", gotText.String(), gotFinish, usage)
	}
}

func TestSameProviderPaidKeyFailoverAndClientCancel(t *testing.T) {
	clk := &mockClock{}
	clk.now.Store(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC).UnixNano())

	var key1Hits, key2Hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify Google AI Studio NEVER receives Authorization: Bearer header.
		if auth := r.Header.Get("Authorization"); auth != "" {
			t.Errorf("Gemini BYOK unexpectedly sent Authorization header %q", auth)
		}
		key := r.Header.Get("x-goog-api-key")
		if key == "AIzaKeyOne111111" {
			key1Hits.Add(1)
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"rate limited"}`))
			return
		}
		key2Hits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n"))
	}))
	defer srv.Close()

	pool := NewRouterPool(&GeminiBYOKAdapter{Client: srv.Client()}).WithClock(clk)
	pool.SetPolicy(FailoverPolicy{AllowPaidKeyFailover: false})

	acc1 := AccountRef{ID: "gem-1", Provider: "gemini_api_key", BaseURL: srv.URL, APIKey: "AIzaKeyOne111111", PaidMetered: true}
	acc2 := AccountRef{ID: "gem-2", Provider: "gemini_api_key", BaseURL: srv.URL, APIKey: "AIzaKeyTwo222222", PaidMetered: true}
	oai := AccountRef{ID: "oai-1", Provider: "openai_api_key", BaseURL: srv.URL, APIKey: "sk-x", PaidMetered: true}

	if !pool.IsFailoverCompatible(acc1, acc2) {
		t.Fatalf("same-provider paid keys MUST rotate even with AllowPaidKeyFailover=false")
	}
	if pool.IsFailoverCompatible(acc1, oai) {
		t.Fatalf("cross-provider paid key MUST remain blocked when AllowPaidKeyFailover=false")
	}

	var out strings.Builder
	chosen, _, err := pool.ExecuteStream(context.Background(), acc1, []AccountRef{acc1, acc2}, GenerateRequest{Model: "gemini-2.5-flash"}, func(ch StreamChunk) error {
		out.WriteString(ch.Text)
		return nil
	})
	if err != nil {
		t.Fatalf("ExecuteStream failover failed: %v", err)
	}
	if chosen.ID != "gem-2" || out.String() != "ok" || key1Hits.Load() != 1 || key2Hits.Load() != 1 {
		t.Fatalf("unexpected failover execution: chosen=%s out=%q hits=(%d,%d)", chosen.ID, out.String(), key1Hits.Load(), key2Hits.Load())
	}
	if pool.IsHealthy("gem-1") {
		t.Fatalf("expected gem-1 in cooldown after 429")
	}
	clk.Advance(65 * time.Second)
	if !pool.IsHealthy("gem-1") {
		t.Fatalf("expected gem-1 healthy after cooldown expires")
	}
}

func TestAnthropicMessageStopAndContextCancel(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}\n\n")
		_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	ad := &AnthropicAdapter{Client: srv.Client()}
	var thinking, finish string
	_, err := ad.StreamGenerate(context.Background(), AccountRef{ID: "ant1", Provider: "anthropic", BaseURL: srv.URL, APIKey: "sk-ant"}, GenerateRequest{Model: "claude-opus-4-1"}, func(ch StreamChunk) error {
		thinking += ch.Thinking
		if ch.FinishReason != "" {
			finish = ch.FinishReason
		}
		return nil
	})
	if err != nil || thinking != "hmm" || finish != "STOP" {
		t.Fatalf("Anthropic message_stop mismatch: err=%v thinking=%q finish=%q", err, thinking, finish)
	}

	// Verify canceled context aborts PromptStream immediately without hanging.
	cCtx, cancel := context.WithCancel(context.Background())
	cancel()
	err = StreamSSEEvents(cCtx, strings.NewReader("data: {}\n\n"), func(_, _ string) error { return nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled on pre-canceled stream, got %v", err)
	}
}

func TestDaemonCapabilityTokenRequired(t *testing.T) {
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", t.TempDir())
	d := NewDaemonServer(DaemonOptions{SessionToken: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"})
	ts := httptest.NewServer(d.Handler())
	defer ts.Close()

	// Unauthenticated health works
	hRes, err := http.Get(ts.URL + "/health")
	if err != nil || hRes.StatusCode != 200 {
		t.Fatalf("expected /health 200, got %v %v", hRes, err)
	}
	_ = hRes.Body.Close()

	// Local admin route without capability token MUST fail closed with 403.
	uRes, err := http.Post(ts.URL+"/v1/responses", "application/json", strings.NewReader(`{}`))
	if err != nil || uRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without token, got %v %v", uRes, err)
	}
	_ = uRes.Body.Close()

	// Spoofed remote gateway header MUST fail closed even with token!
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/responses", strings.NewReader(`{"model":"gpt-4o"}`))
	req.Header.Set("X-Agy-Session-Token", d.SessionToken())
	req.Header.Set("X-Agy-Remote-Gateway", "1")
	gRes, err := http.DefaultClient.Do(req)
	if err != nil || gRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed gateway header, got %v %v", gRes, err)
	}
	_ = gRes.Body.Close()
}

func TestDaemonLiveHTTPSSEEndToEnd(t *testing.T) {
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", t.TempDir())

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case strings.HasSuffix(r.URL.Path, "/chat/completions"):
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"chat-ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case strings.HasSuffix(r.URL.Path, "/responses"):
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"resp-ok\"}\n\n")
			_, _ = io.WriteString(w, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":4,\"output_tokens\":1}}}\n\n")
		case strings.HasSuffix(r.URL.Path, "/messages"):
			_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"anth-ok\"}}\n\n")
			_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	d := NewDaemonServer(DaemonOptions{
		SessionToken: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		HTTPClient:   upstream.Client(),
	})
	ts := httptest.NewServer(d.Handler())
	defer ts.Close()

	cases := []struct {
		path     string
		body     string
		wantText string
		wantEnd  string
	}{
		{
			path:     "/v1/chat/completions",
			body:     `{"model":"gpt-4o","provider":"openai","api_key":"sk-test","base_url":"` + upstream.URL + `","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			wantText: `"content":"chat-ok"`,
			wantEnd:  "data: [DONE]",
		},
		{
			path:     "/v1/responses",
			body:     `{"model":"gpt-5","provider":"openai","api_key":"sk-test","base_url":"` + upstream.URL + `","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			wantText: `"delta":"resp-ok"`,
			wantEnd:  "event: response.completed",
		},
		{
			path:     "/v1/messages",
			body:     `{"model":"claude-sonnet-4-5","api_key":"sk-ant","base_url":"` + upstream.URL + `","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			wantText: `"text":"anth-ok"`,
			wantEnd:  "event: message_stop",
		},
	}

	for _, tc := range cases {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Agy-Session-Token", d.SessionToken())
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", tc.path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		out := string(raw)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("POST %s status=%d body=%s", tc.path, res.StatusCode, out)
		}
		if !strings.Contains(out, tc.wantText) || !strings.Contains(out, tc.wantEnd) {
			t.Fatalf("POST %s missing expected SSE chunk %s or %s in %s", tc.path, tc.wantText, tc.wantEnd, out)
		}
	}
}
