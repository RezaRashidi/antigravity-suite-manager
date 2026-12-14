package accounts

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

type oauthRound2RoundTripFunc func(*http.Request) (*http.Response, error)

func (f oauthRound2RoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestRefreshGoogleTokenSingleflightWaiterRespectsContextCancel(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "test-client-id")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "test-client-secret")

	started := make(chan struct{})
	release := make(chan struct{})

	blockingClient := &http.Client{
		Transport: oauthRound2RoundTripFunc(func(req *http.Request) (*http.Response, error) {
			select {
			case <-started:
			default:
				close(started)
			}
			<-release
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       io.NopCloser(bytes.NewBufferString(`{"access_token":"fresh-access-tok","expires_in":3600}`)),
			}, nil
		}),
	}

	rec := &RawAccountRecord{
		Email:        "waiter-test@example.com",
		Provider:     "google_oauth",
		AccessToken:  redact.Secret("stale-tok"),
		RefreshToken: redact.Secret("refresh-tok-123"),
		Expiry:       time.Now().Add(-time.Minute),
	}

	type res struct {
		tok string
		err error
	}
	leaderDone := make(chan res, 1)
	go func() {
		tok, err := RefreshGoogleTokenSingleflight(context.Background(), blockingClient, rec, true)
		leaderDone <- res{tok: tok, err: err}
	}()

	<-started

	waiterCtx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	gotTok, gotErr := RefreshGoogleTokenSingleflight(waiterCtx, blockingClient, rec, true)
	elapsed := time.Since(t0)

	if !errors.Is(gotErr, context.DeadlineExceeded) {
		t.Fatalf("expected waiter to fail with context.DeadlineExceeded, got err=%v tok=%q", gotErr, gotTok)
	}
	if gotTok != "stale-tok" {
		t.Fatalf("expected waiter to return existing token on ctx cancel, got %q", gotTok)
	}
	if elapsed > time.Second {
		t.Fatalf("waiter blocked too long after context cancellation: %v", elapsed)
	}

	close(release)
	lr := <-leaderDone
	if lr.err != nil || lr.tok != "fresh-access-tok" {
		t.Fatalf("leader refresh failed: tok=%q err=%v", lr.tok, lr.err)
	}
}
