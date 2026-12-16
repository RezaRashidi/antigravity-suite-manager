package sharegw

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBuildSuiteAssetTagsAndGuestHTML_MobileViewportAndTelemetry(t *testing.T) {
	srvInjection := buildGuestHTMLInjection(nil, true, true, "")
	for _, want := range []string{
		mobileViewportMetaTag,
		`/_suite/mobile.css`,
		`apple-mobile-web-app-status-bar-style`,
		`AudioWorkletNode`,
		`agy-mobile-sidebar`,
	} {
		if !strings.Contains(srvInjection, want) {
			t.Fatalf("server HTML injection missing %q", want)
		}
	}

	fullInjection := buildGuestHTMLInjection(&ShareEntry{Scope: "full"}, false, true, "")
	for _, want := range []string{mobileViewportMetaTag, `/_suite/mobile.css`, `AudioWorkletNode`} {
		if !strings.Contains(fullInjection, want) {
			t.Fatalf("full share injection missing %q", want)
		}
	}

	guestInjection := buildGuestHTMLInjection(&ShareEntry{Scope: "chat", CascadeID: "11111111-2222-3333-4444-555555555555", Mode: "readonly"}, false, true, "")
	for _, want := range []string{
		mobileViewportMetaTag,
		`/_suite/mobile.css`,
		`#antigravity-account-pill`,
		`safe-area-inset-top`,
	} {
		if !strings.Contains(guestInjection, want) {
			t.Fatalf("guest chat injection missing %q", want)
		}
	}

	var loginBuf bytes.Buffer
	err := loginPageTmpl.Execute(&loginBuf, map[string]any{
		"Title": "Sign In", "Heading": "Sign In", "ServerMode": true,
	})
	if err != nil {
		t.Fatalf("login template execute: %v", err)
	}
	loginHTML := loginBuf.String()
	for _, want := range []string{
		`viewport-fit=cover`,
		`interactive-widget=resizes-content`,
		`min-height:100dvh`,
		`font-size:16px`,
	} {
		if !strings.Contains(loginHTML, want) {
			t.Fatalf("login page missing mobile rule %q", want)
		}
	}
}

func TestServeSuiteAsset_MobileCSS_QRShareJS_Telemetry_AndPublicPWAIcons(t *testing.T) {
	s := NewServer(Config{Enabled: true, Username: "admin", PasswordHash: "$2a$10$dummyhashdummyhashdummyhashdummyhashdummyhashdu", Port: 43001})

	// 1. /_suite/mobile.css allowed even in single-chat guest session
	recCSS := httptest.NewRecorder()
	reqCSS := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:42999/_suite/mobile.css", nil)
	if !s.ServeSuiteAsset(recCSS, reqCSS, ShareEntry{Scope: "chat"}, false) {
		t.Fatal("expected ServeSuiteAsset to handle /_suite/mobile.css in chat scope")
	}
	if recCSS.Code != http.StatusOK || !strings.Contains(recCSS.Body.String(), "100dvh") {
		t.Fatalf("unexpected mobile.css response: code=%d len=%d", recCSS.Code, recCSS.Body.Len())
	}

	// 2. /_suite/experiments.js mounts real telemetry bundle (regression for missing 01_core.js filename bug)
	recExp := httptest.NewRecorder()
	reqExp := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:43001/_suite/experiments.js", nil)
	if !s.ServeSuiteAsset(recExp, reqExp, ShareEntry{Scope: "full"}, true) {
		t.Fatal("expected ServeSuiteAsset to handle /_suite/experiments.js")
	}
	if !strings.Contains(recExp.Body.String(), "openUsageDashboardModal") || !strings.Contains(recExp.Body.String(), "suite-speed-telemetry-pill") {
		t.Fatalf("experiments.js missing mounted telemetry parts (01_daily_svg_chart / 02_usage_dashboard_modal / 03_speed_telemetry)")
	}

	// 3. /_suite/multi_account.js includes offline SVG QR generator from 00_qr_svg.js
	recMA := httptest.NewRecorder()
	reqMA := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:43001/_suite/multi_account.js", nil)
	if !s.ServeSuiteAsset(recMA, reqMA, ShareEntry{Scope: "full"}, true) {
		t.Fatal("expected ServeSuiteAsset to handle /_suite/multi_account.js")
	}
	if !strings.Contains(recMA.Body.String(), "__AntigravityQrSvg") {
		t.Fatal("multi_account.js missing 00_qr_svg.js QR code module")
	}

	// 4. Server Mode PWA icons reachable without session cookie (iOS Home Screen fetch)
	for _, iconPath := range []string{"/_suite/icon-192.png", "/_suite/icon-512.png"} {
		recIcon := httptest.NewRecorder()
		reqIcon := httptest.NewRequest(http.MethodGet, "http://192.168.1.42:43001"+iconPath, nil)
		s.serveGatewayHTTP(recIcon, reqIcon, "server")
		if recIcon.Code != http.StatusOK {
			t.Fatalf("expected 200 OK for unauth PWA %s, got %d", iconPath, recIcon.Code)
		}
		if ct := recIcon.Header().Get("Content-Type"); !strings.Contains(ct, "image/png") {
			t.Fatalf("expected image/png for %s, got %q", iconPath, ct)
		}
		if body := recIcon.Body.Bytes(); len(body) < 8 || string(body[:4]) != "\x89PNG" {
			t.Fatalf("expected valid PNG signature for %s", iconPath)
		}
	}
}
