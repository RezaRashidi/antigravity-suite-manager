package sharegw

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"image/png"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"golang.org/x/crypto/hkdf"
	"google.golang.org/protobuf/encoding/protowire"
	_ "modernc.org/sqlite"
)

func decryptRFC8291ForTest(t *testing.T, uaPriv *ecdh.PrivateKey, authSecret, body []byte) []byte {
	t.Helper()
	if len(body) < 86+17 {
		t.Fatalf("aes128gcm body too short: %d", len(body))
	}
	salt := body[:16]
	rs := binary.BigEndian.Uint32(body[16:20])
	if rs != 4096 {
		t.Fatalf("unexpected rs = %d, want 4096", rs)
	}
	idLen := int(body[20])
	if idLen != 65 {
		t.Fatalf("unexpected keyid length = %d, want 65", idLen)
	}
	asPubBytes := body[21 : 21+idLen]
	ciphertext := body[21+idLen:]

	asPub, err := ecdh.P256().NewPublicKey(asPubBytes)
	if err != nil {
		t.Fatalf("parse server pub: %v", err)
	}
	shared, err := uaPriv.ECDH(asPub)
	if err != nil {
		t.Fatalf("ECDH failed: %v", err)
	}
	prkKey := hkdf.Extract(sha256.New, shared, authSecret)
	info := append(append([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes()...), asPubBytes...)
	ikm, err := hkdfExpandBytes(prkKey, info, 32)
	if err != nil {
		t.Fatalf("hkdf ikm: %v", err)
	}
	prk := hkdf.Extract(sha256.New, ikm, salt)
	cek, err := hkdfExpandBytes(prk, []byte("Content-Encoding: aes128gcm\x00"), 16)
	if err != nil {
		t.Fatalf("hkdf cek: %v", err)
	}
	nonce, err := hkdfExpandBytes(prk, []byte("Content-Encoding: nonce\x00"), 12)
	if err != nil {
		t.Fatalf("hkdf nonce: %v", err)
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		t.Fatalf("aes cipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	plain, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		t.Fatalf("gcm decrypt: %v", err)
	}
	if len(plain) == 0 || plain[len(plain)-1] != 0x02 {
		t.Fatalf("missing RFC 8291 final delimiter byte 0x02")
	}
	return plain[:len(plain)-1]
}

func verifyVAPIDHeaderForTest(t *testing.T, authHdr, expectedPubB64, expectedAud string) {
	t.Helper()
	if !strings.HasPrefix(authHdr, "vapid ") {
		t.Fatalf("Authorization missing vapid prefix: %q", authHdr)
	}
	var jwtTok, keyParam string
	for _, part := range strings.Split(strings.TrimPrefix(authHdr, "vapid "), ",") {
		kv := strings.SplitN(strings.TrimSpace(part), "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "t":
			jwtTok = kv[1]
		case "k":
			keyParam = kv[1]
		}
	}
	if keyParam != expectedPubB64 {
		t.Fatalf("VAPID k mismatch: got %q, want %q", keyParam, expectedPubB64)
	}
	segs := strings.Split(jwtTok, ".")
	if len(segs) != 3 {
		t.Fatalf("invalid JWT segments: %q", jwtTok)
	}
	pubRaw, err := decodeBase64Flexible(keyParam)
	if err != nil || len(pubRaw) != 65 {
		t.Fatalf("invalid pub key: %v", err)
	}
	pub := &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     new(big.Int).SetBytes(pubRaw[1:33]),
		Y:     new(big.Int).SetBytes(pubRaw[33:65]),
	}
	sigRaw, err := decodeBase64Flexible(segs[2])
	if err != nil || len(sigRaw) != 64 {
		t.Fatalf("invalid ES256 sig: %v", err)
	}
	digest := sha256.Sum256([]byte(segs[0] + "." + segs[1]))
	r := new(big.Int).SetBytes(sigRaw[:32])
	s := new(big.Int).SetBytes(sigRaw[32:64])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		t.Fatal("VAPID ES256 JWT signature verification failed")
	}
	claimsRaw, err := decodeBase64Flexible(segs[1])
	if err != nil {
		t.Fatalf("decode JWT claims: %v", err)
	}
	var claims struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	if claims.Aud != expectedAud {
		t.Fatalf("VAPID aud = %q, want %q", claims.Aud, expectedAud)
	}
	if claims.Exp <= time.Now().Unix() {
		t.Fatalf("VAPID JWT expired: %d", claims.Exp)
	}
}

func TestServerModeNotificationsAndGuestIsolation(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())

	if !strings.Contains(gatewayHTMLCSP, "media-src 'self' blob: data:;") {
		t.Fatalf("gatewayHTMLCSP missing media-src directive for voice chat audio: %s", gatewayHTMLCSP)
	}

	srv := NewServer(DefaultConfig())
	srv.pushMgr.statePath = filepath.Join(t.TempDir(), "server_push.json")

	en := true
	pw := "StrongTestPass!99"
	dom := "portal.example.org"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:  &en,
		Password: &pw,
		Domain:   &dom,
	}); err != nil {
		t.Fatalf("UpdateServerConfig: %v", err)
	}

	// Mint authenticated Server Mode session cookie
	rawSID := "srv-sid-test-0123456789abcdef0123456789"
	srv.mu.Lock()
	srv.srvSessions[hashServerSessionID(rawSID)] = ServerSessionInfo{
		ID:        hashServerSessionID(rawSID),
		ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	}
	// Seed a chat guest session and a full guest session
	chatShare := ShareEntry{Token: "chat-tok-1234", Scope: "chat", Mode: "readonly", CascadeID: "conv-123", CreatedAt: time.Now().UnixMilli(), ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}
	fullShare := ShareEntry{Token: "full-tok-1234", Scope: "full", Mode: "interactive", CreatedAt: time.Now().UnixMilli(), ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}
	srv.shares[chatShare.Token] = chatShare
	srv.shares[fullShare.Token] = fullShare
	srv.mu.Unlock()
	chatSID := srv.IssueBoundedGuestSession(chatShare.Token, "")
	fullSID := srv.IssueBoundedGuestSession(fullShare.Token, "")
	chatCookie := chatShare.Token + ":" + chatSID
	fullCookie := fullShare.Token + ":" + fullSID

	srvGW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer srvGW.Close()

	guestChatGW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "chat")
	}))
	defer guestChatGW.Close()

	guestFullGW := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "full")
	}))
	defer guestFullGW.Close()

	doReq := func(base, path, cookieName, cookieVal string) *http.Response {
		req, err := http.NewRequest(http.MethodGet, base+path, nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.AddCookie(&http.Cookie{Name: cookieName, Value: cookieVal})
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do %s: %v", path, err)
		}
		return resp
	}

	// 1. Server Mode serves /sw.js, /_suite/manifest.webmanifest, and /api/server/push/vapid-key
	swRes := doReq(srvGW.URL, "/sw.js", serverSessionCookieName, rawSID)
	swBody, _ := io.ReadAll(swRes.Body)
	_ = swRes.Body.Close()
	if swRes.StatusCode != http.StatusOK || swRes.Header.Get("Service-Worker-Allowed") != "/" {
		t.Fatalf("GET /sw.js status=%d allowed=%q", swRes.StatusCode, swRes.Header.Get("Service-Worker-Allowed"))
	}
	if !strings.Contains(string(swBody), "showNotification") {
		t.Fatalf("/sw.js missing push handler")
	}

	manRes := doReq(srvGW.URL, "/_suite/manifest.webmanifest", serverSessionCookieName, rawSID)
	manBody, _ := io.ReadAll(manRes.Body)
	_ = manRes.Body.Close()
	if manRes.StatusCode != http.StatusOK || !strings.Contains(string(manBody), `"display": "standalone"`) ||
		!strings.Contains(string(manBody), `"192x192"`) || !strings.Contains(string(manBody), `"512x512"`) {
		t.Fatalf("GET manifest missing WebAPK fields: status=%d body=%s", manRes.StatusCode, manBody)
	}
	for _, ic := range []struct {
		path string
		dim  int
	}{
		{"/_suite/icon-192.png", 192},
		{"/_suite/icon-512.png", 512},
	} {
		icRes := doReq(srvGW.URL, ic.path, serverSessionCookieName, rawSID)
		cfg, err := png.DecodeConfig(icRes.Body)
		_ = icRes.Body.Close()
		if icRes.StatusCode != http.StatusOK || err != nil || cfg.Width != ic.dim || cfg.Height != ic.dim {
			t.Fatalf("icon %s invalid: status=%d err=%v cfg=%+v", ic.path, icRes.StatusCode, err, cfg)
		}
	}
	if !strings.Contains(string(swBody), "agy-open-conversation") || strings.Contains(string(swBody), "focused.navigate(") {
		t.Fatalf("/sw.js notificationclick must use SPA postMessage instead of forced focused.navigate")
	}
	favRes := doReq(srvGW.URL, "/_suite/favicon.png", "", "")
	favCfg, favErr := png.DecodeConfig(favRes.Body)
	_ = favRes.Body.Close()
	if favRes.StatusCode != http.StatusOK || favErr != nil || favCfg.Width != 192 || favCfg.Height != 192 {
		t.Fatalf("/_suite/favicon.png invalid: status=%d err=%v cfg=%+v", favRes.StatusCode, favErr, favCfg)
	}

	vkRes := doReq(srvGW.URL, "/api/server/push/vapid-key", serverSessionCookieName, rawSID)
	var vkOut struct {
		OK        bool   `json:"ok"`
		PublicKey string `json:"publicKey"`
	}
	_ = json.NewDecoder(vkRes.Body).Decode(&vkOut)
	_ = vkRes.Body.Close()
	if vkRes.StatusCode != http.StatusOK || !vkOut.OK || vkOut.PublicKey == "" {
		t.Fatalf("vapid-key status=%d out=%+v", vkRes.StatusCode, vkOut)
	}

	// 2. Guest share sessions (both chat and full) are forbidden from /sw.js, manifest, and /api/server/push/*
	for _, tc := range []struct {
		url, cookie string
	}{
		{guestChatGW.URL, chatCookie},
		{guestFullGW.URL, fullCookie},
	} {
		for _, p := range []string{"/sw.js", "/_suite/manifest.webmanifest", "/_suite/icon-192.png", "/_suite/icon-512.png", "/api/server/push/vapid-key"} {
			r := doReq(tc.url, p, guestSessionCookieName, tc.cookie)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusForbidden {
				t.Fatalf("guest %s %s expected 403, got %d", tc.url, p, r.StatusCode)
			}
		}
	}

	// 3. Server HTML injection contains SW registration + push helper; guest HTML does not
	srvHTML := buildGuestHTMLInjection(nil, true, true, "")
	if !strings.Contains(srvHTML, "/sw.js") || !strings.Contains(srvHTML, "manifest.webmanifest") {
		t.Fatalf("server HTML missing SW/manifest tags")
	}
	guestHTML := buildGuestHTMLInjection(&chatShare, false, true, "")
	if strings.Contains(guestHTML, "/sw.js") || strings.Contains(guestHTML, "push/subscribe") {
		t.Fatalf("guest HTML leaked Server Mode push scripts")
	}
}

func TestWebPushEncryptionSSRFAndWatcher(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())

	stateFile := filepath.Join(t.TempDir(), "server_push.json")
	pm := newPushManager()
	pm.statePath = stateFile

	// Generate subscriber ECDH P-256 keypair & auth secret
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen ua key: %v", err)
	}
	authSecret := make([]byte, 16)
	_, _ = io.ReadFull(rand.Reader, authSecret)
	uaPubB64 := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	authB64 := base64.RawURLEncoding.EncodeToString(authSecret)

	// Without EnableTestLoopback, SSRF validation must block http and loopback/private targets
	for _, bad := range []string{
		"http://push.example.com/sub/1",
		"https://127.0.0.1/sub/1",
		"https://10.0.0.1/sub/1",
		"https://169.254.169.254/latest/meta-data",
	} {
		if _, err := pm.Subscribe(context.Background(), PushSubscription{
			Endpoint: bad,
			P256dh:   uaPubB64,
			Auth:     authB64,
		}); err == nil {
			t.Fatalf("expected SSRF/scheme error for %s, got nil", bad)
		}
	}

	// Enable loopback push mock server for cryptographic RFC 8291 verification
	restore := netprobe.EnableTestLoopback()
	defer restore()

	var mu sync.Mutex
	var received []PushMessage
	returnGone := false

	var pushMock *httptest.Server
	pushMock = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gone := returnGone
		mu.Unlock()
		if gone {
			w.WriteHeader(http.StatusGone)
			return
		}
		if r.Header.Get("Content-Encoding") != "aes128gcm" {
			http.Error(w, "bad encoding", http.StatusBadRequest)
			return
		}
		pubKey, _, _ := pm.PublicKey()
		verifyVAPIDHeaderForTest(t, r.Header.Get("Authorization"), pubKey, pushMock.URL)
		rawBody, _ := io.ReadAll(r.Body)
		plain := decryptRFC8291ForTest(t, uaPriv, authSecret, rawBody)
		var msg PushMessage
		if err := json.Unmarshal(plain, &msg); err != nil {
			t.Fatalf("unmarshal decrypted push payload: %v", err)
		}
		mu.Lock()
		received = append(received, msg)
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushMock.Close()
	pm.httpClient = pushMock.Client()

	if count, err := pm.Subscribe(context.Background(), PushSubscription{
		Endpoint: pushMock.URL + "/push/dev-1",
		P256dh:   uaPubB64,
		Auth:     authB64,
	}); err != nil || count != 1 {
		t.Fatalf("Subscribe failed: count=%d err=%v", count, err)
	}

	// Verify file permissions are 0600 and reload preserves keys & subscriptions
	info, err := os.Stat(stateFile)
	if err != nil {
		t.Fatalf("stat push state: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("push state perms = %o, want 0600", info.Mode().Perm())
	}
	pub1, _, _ := pm.PublicKey()
	pm2 := newPushManager()
	pm2.statePath = stateFile
	pub2, cnt2, err := pm2.PublicKey()
	if err != nil || pub1 != pub2 || cnt2 != 1 {
		t.Fatalf("reload mismatch: pub1=%q pub2=%q cnt=%d err=%v", pub1, pub2, cnt2, err)
	}

	// Build SQLite DB and verify RUNNING -> IDLE watcher sends redacted notification once
	dbPath := filepath.Join(t.TempDir(), "conversation_summaries.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open test sqlite: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE conversation_summaries (
		conversation_id text PRIMARY KEY,
		title text,
		preview text,
		status text,
		not_fully_idle numeric
	)`); err != nil {
		t.Fatalf("create table: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO conversation_summaries VALUES ('cid-1', 'Secret sk-1234567890abcdef', 'Done checking user1@example.com', 'CASCADE_RUN_STATUS_RUNNING', 1)`); err != nil {
		t.Fatalf("insert running: %v", err)
	}

	watcher := newConvWatcher(pm, dbPath)
	// First poll seeds state without spamming
	if sent, err := watcher.pollOnce(context.Background()); err != nil || sent != 0 {
		t.Fatalf("seed poll sent=%d err=%v, want 0", sent, err)
	}

	// Advance status to IDLE cleanly and bump mtime by modifying DB
	time.Sleep(15 * time.Millisecond)
	if _, err := db.Exec(`UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0 WHERE conversation_id='cid-1'`); err != nil {
		t.Fatalf("update idle: %v", err)
	}
	// Ensure mtime stamp differs even on coarse filesystems
	now := time.Now().Add(time.Second)
	_ = os.Chtimes(dbPath, now, now)

	if sent, err := watcher.pollOnce(context.Background()); err != nil || sent != 1 {
		t.Fatalf("transition poll sent=%d err=%v, want 1", sent, err)
	}
	// Immediate repeat poll with same stamp sends 0
	if sent, err := watcher.pollOnce(context.Background()); err != nil || sent != 0 {
		t.Fatalf("unchanged poll sent=%d err=%v, want 0", sent, err)
	}

	mu.Lock()
	if len(received) != 1 {
		mu.Unlock()
		t.Fatalf("received %d push messages, want 1", len(received))
	}
	gotMsg := received[0]
	mu.Unlock()
	if strings.Contains(gotMsg.Title, "sk-1234567890abcdef") {
		t.Fatalf("secret leaked unredacted in push title: %q", gotMsg.Title)
	}
	if gotMsg.URL != "/c/cid-1" {
		t.Fatalf("unexpected push URL %q, want /c/cid-1", gotMsg.URL)
	}

	// HTTP 410 Gone prunes expired subscription automatically
	mu.Lock()
	returnGone = true
	mu.Unlock()
	sent, removed, failed := pm.SendAll(context.Background(), PushMessage{Title: "Ping", Body: "Test", URL: "/"})
	if sent != 0 || removed != 1 || failed != 0 || pm.SubscriptionCount() != 0 {
		t.Fatalf("410 prune mismatch: sent=%d removed=%d failed=%d count=%d", sent, removed, failed, pm.SubscriptionCount())
	}
	_ = bytes.Equal
}

func TestServerConfigConnectedIPsDedupeAndMasterPWAIcon(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())

	srv := NewServer(DefaultConfig())
	now := time.Now().UnixMilli()
	srv.mu.Lock()
	srv.srvSessions["s1"] = ServerSessionInfo{ID: "s1", LastIP: "203.0.113.10", HTTPActiveUntil: now + 60_000, ExpiresAt: now + 300_000}
	srv.srvSessions["s2"] = ServerSessionInfo{ID: "s2", LastIP: "203.0.113.10", HTTPActiveUntil: now + 60_000, ExpiresAt: now + 300_000}
	srv.srvSessions["s3"] = ServerSessionInfo{ID: "s3", LastIP: "198.51.100.7", HTTPActiveUntil: now - 5_000, ExpiresAt: now + 300_000}
	srv.mu.Unlock()

	view := srv.GetServerConfigView()
	if !view.IsConnected {
		t.Fatalf("expected IsConnected=true with active HTTP sessions")
	}
	if len(view.ConnectedIPs) != 1 || view.ConnectedIPs[0] != "203.0.113.10" {
		t.Fatalf("expected deduplicated ConnectedIPs [203.0.113.10], got %+v", view.ConnectedIPs)
	}

	srv.mu.Lock()
	srv.srvSessions["s1"] = ServerSessionInfo{ID: "s1", LastIP: "203.0.113.10", HTTPActiveUntil: now - 1_000, ExpiresAt: now + 300_000}
	srv.srvSessions["s2"] = ServerSessionInfo{ID: "s2", LastIP: "203.0.113.10", HTTPActiveUntil: now - 1_000, ExpiresAt: now + 300_000}
	srv.mu.Unlock()
	idleView := srv.GetServerConfigView()
	if idleView.IsConnected || len(idleView.ConnectedIPs) != 0 {
		t.Fatalf("expected idle view disconnected with 0 IPs, got IsConnected=%v IPs=%+v", idleView.IsConnected, idleView.ConnectedIPs)
	}

	if len(suiteassets.MasterIconPNG) == 0 || len(suiteassets.ServerIconPNG) == 0 {
		t.Fatalf("expected embedded MasterIconPNG and ServerIconPNG bytes")
	}
	for _, dim := range []int{192, 512} {
		raw := renderPWAIconPNG(dim)
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("png.Decode(%d): %v", dim, err)
		}
		if img.Bounds().Dx() != dim || img.Bounds().Dy() != dim {
			t.Fatalf("unexpected icon dims %v, want %dx%d", img.Bounds(), dim, dim)
		}
		cr, cg, cb, ca := img.At(2, 2).RGBA()
		if uint8(cr>>8) > 35 || uint8(cg>>8) > 35 || uint8(cb>>8) > 40 || uint8(ca>>8) != 0xff {
			t.Fatalf("expected dark ServerIconPNG corner background, got (%d,%d,%d,%d)", cr>>8, cg>>8, cb>>8, ca>>8)
		}
		brightPixels := 0
		for y := dim / 4; y < (3*dim)/4; y += 2 {
			for x := dim / 4; x < (3*dim)/4; x += 2 {
				r, g, b, _ := img.At(x, y).RGBA()
				if r>>8 > 140 || g>>8 > 140 || b>>8 > 140 {
					brightPixels++
				}
			}
		}
		if brightPixels < 50 {
			t.Fatalf("icon %d appears blank/missing ServerIconPNG logo pixels: %d", dim, brightPixels)
		}
	}
	favImg, favErr := png.Decode(bytes.NewReader(renderPWAFaviconPNG(192)))
	if favErr != nil {
		t.Fatalf("decode favicon: %v", favErr)
	}
	fr, fg, fb, fa := favImg.At(2, 2).RGBA()
	if uint8(fr>>8) > 35 || uint8(fg>>8) > 35 || uint8(fb>>8) > 40 || uint8(fa>>8) != 0xff {
		t.Fatalf("expected dark ServerIconPNG favicon corner, got (%d,%d,%d,%d)", fr>>8, fg>>8, fb>>8, fa>>8)
	}
}

func TestNotifyWatcherSkipsSubagentExtractsTranscriptAndBadge(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())

	// 1. Verify transparent-background 96x96 Android notification badge & SW App Badge wiring
	badgeBytes := renderPWABadgePNG(96)
	badgeImg, err := png.Decode(bytes.NewReader(badgeBytes))
	if err != nil {
		t.Fatalf("png.Decode(badge-96): %v", err)
	}
	if badgeImg.Bounds().Dx() != 96 || badgeImg.Bounds().Dy() != 96 {
		t.Fatalf("badge dims=%v, want 96x96", badgeImg.Bounds())
	}
	_, _, _, cornerA := badgeImg.At(1, 1).RGBA()
	if cornerA != 0 {
		t.Fatalf("expected transparent corner pixel on badge-96, got alpha=%d", cornerA)
	}
	whiteSilPx := 0
	for y := 20; y < 76; y += 2 {
		for x := 20; x < 76; x += 2 {
			_, _, _, a := badgeImg.At(x, y).RGBA()
			if a>>8 > 100 {
				whiteSilPx++
			}
		}
	}
	if whiteSilPx < 30 {
		t.Fatalf("badge-96 missing opaque logo silhouette pixels: %d", whiteSilPx)
	}
	if !strings.Contains(serverServiceWorkerJS, "badge: '/_suite/badge-96.png'") || !strings.Contains(serverServiceWorkerJS, "setAppBadge") || !strings.Contains(serverServiceWorkerJS, "clearAppBadge") {
		t.Fatalf("service worker missing transparent badge or App Badging API calls")
	}
	notifJS := buildServerNotificationJS()
	if !strings.Contains(notifJS, "hasPushSub") || !strings.Contains(notifJS, "agy-clear-badge") {
		t.Fatalf("server notification script missing duplicate suppression or badge clear message")
	}

	// 2. Verify convWatcher filters subagents & unnamed rows, and reads actual PLANNER_RESPONSE from transcript.jsonl
	restore := netprobe.EnableTestLoopback()
	defer restore()

	pm := newPushManager()
	pm.statePath = filepath.Join(t.TempDir(), "server_push.json")
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSec := make([]byte, 16)
	_, _ = rand.Read(authSec)
	var received []PushMessage
	var mu sync.Mutex
	pushMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		plain := decryptRFC8291ForTest(t, uaPriv, authSec, rawBody)
		var msg PushMessage
		_ = json.Unmarshal(plain, &msg)
		mu.Lock()
		received = append(received, msg)
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushMock.Close()
	pm.httpClient = pushMock.Client()

	// Wrap SendAll check via real pushMock + direct poll transcript check
	if _, subErr := pm.Subscribe(context.Background(), PushSubscription{
		Endpoint: pushMock.URL + "/push/sub1",
		P256dh:   base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
		Auth:     base64.RawURLEncoding.EncodeToString(authSec),
	}); subErr != nil {
		t.Fatalf("Subscribe failed: %v", subErr)
	}

	tmpRoot := t.TempDir()
	brainDir := filepath.Join(tmpRoot, "brain")
	logDir := filepath.Join(brainDir, "cid-main", ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	trLines := strings.Join([]string{
		`{"type":"USER_INPUT","content":"hello?"}`,
		`{"type":"PLANNER_RESPONSE","thinking":"hmm","tool_calls":[{"name":"ls"}]}`,
		`{"type":"PLANNER_RESPONSE","content":"**Deploy complete!** Check token sk-1234567890abcdef and [status](https://example.org/ok)."}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(logDir, "transcript.jsonl"), []byte(trLines), 0o600); err != nil {
		t.Fatal(err)
	}

	// Verify transcript extraction directly
	snippet := readTranscriptTailReply(brainDir, "", "cid-main")
	if !strings.Contains(snippet, "Deploy complete! Check") || strings.Contains(snippet, "sk-1234567890abcdef") || strings.Contains(snippet, "hello?") {
		t.Fatalf("unexpected cleaned transcript snippet: %q", snippet)
	}

	dbPath := filepath.Join(tmpRoot, "conversation_summaries.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE conversation_summaries (
		conversation_id text PRIMARY KEY,
		title text,
		preview text,
		status text,
		not_fully_idle numeric,
		parent_conversation_id text DEFAULT '',
		nesting_depth integer DEFAULT 0,
		app_data_dir text DEFAULT ''
	)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO conversation_summaries VALUES
		('cid-main', 'سلام', 'سلام', 'CASCADE_RUN_STATUS_RUNNING', 1, '', 0, ''),
		('cid-sub', '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 'cid-main', 1, ''),
		('cid-blank', '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, '', 0, '')
	`); err != nil {
		t.Fatal(err)
	}
	watcher := newConvWatcher(pm, dbPath)
	watcher.brainDir = brainDir
	if sent, err := watcher.pollOnce(context.Background()); err != nil || sent != 0 {
		t.Fatalf("seed poll sent=%d err=%v", sent, err)
	}
	time.Sleep(15 * time.Millisecond)
	if _, err := db.Exec(`UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0`); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(dbPath, now, now)

	// Expect ONLY cid-main pushed (subagent cid-sub and unnamed cid-blank skipped) => count == 1
	sent, err := watcher.pollOnce(context.Background())
	if err != nil || sent != 1 {
		t.Fatalf("expected exactly 1 push (subagent & unnamed skipped), got sent=%d err=%v", sent, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(received) != 1 || received[0].Title != "سلام" || !strings.Contains(received[0].Body, "Deploy complete! Check") || received[0].Body == received[0].Title {
		t.Fatalf("unexpected decrypted push payload: %+v", received)
	}
}

func TestConvWatcher_SuppressesCanceledAndOldTranscript(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	tmpRoot := t.TempDir()
	t.Setenv("HOME", tmpRoot)

	// 1. readTranscriptTailReply must STOP at latest USER_INPUT and never return an earlier turn's reply
	brainDir := filepath.Join(tmpRoot, "brain")
	logDir := filepath.Join(brainDir, "cid-stale", ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	trLines := strings.Join([]string{
		`{"type":"USER_INPUT","content":"first"}`,
		`{"type":"PLANNER_RESPONSE","content":"OLD_REPLY_SHOULD_NOT_LEAK"}`,
		`{"type":"USER_INPUT","content":"second"}`,
		`{"type":"PLANNER_RESPONSE","thinking":"aborted before output"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(logDir, "transcript.jsonl"), []byte(trLines), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readTranscriptTailReply(brainDir, "", "cid-stale"); got != "" {
		t.Fatalf("expected empty tail reply after unresponded USER_INPUT, got %q", got)
	}

	// 2. Manual cancel (killed=1, protobuf termReason=2, interrupted=true, MarkCascadeUserCanceled) must push 0 notifications
	pm := newPushManager()
	pm.statePath = filepath.Join(tmpRoot, "server_push.json")
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSec := make([]byte, 16)
	_, _ = rand.Read(authSec)
	var pushed atomic.Int32
	pushMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pushed.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushMock.Close()
	pm.httpClient = pushMock.Client()
	_, _ = pm.Subscribe(context.Background(), PushSubscription{
		Endpoint: pushMock.URL + "/push/sub1",
		P256dh:   base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
		Auth:     base64.RawURLEncoding.EncodeToString(authSec),
	})

	var pbCanceled []byte
	pbCanceled = protowire.AppendTag(pbCanceled, 28, protowire.VarintType)
	pbCanceled = protowire.AppendVarint(pbCanceled, userCanceledTerminationReason)

	var pbInterrupted []byte
	pbInterrupted = protowire.AppendTag(pbInterrupted, 25, protowire.VarintType)
	pbInterrupted = protowire.AppendVarint(pbInterrupted, 1)

	dbPath := filepath.Join(tmpRoot, "conversation_summaries.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE conversation_summaries (
		conversation_id text PRIMARY KEY,
		title text,
		preview text,
		status text,
		not_fully_idle numeric,
		killed integer DEFAULT 0,
		raw_summary blob,
		parent_conversation_id text DEFAULT '',
		nesting_depth integer DEFAULT 0,
		app_data_dir text DEFAULT ''
	)`); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		id  string
		k   int
		raw []byte
	}{
		{"cid-killed", 1, nil},
		{"cid-pb-cancel", 0, pbCanceled},
		{"cid-pb-interrupted", 0, pbInterrupted},
		{"cid-mem-cancel", 0, nil},
	} {
		if _, err := db.Exec(`INSERT INTO conversation_summaries VALUES (?, 'Chat', 'prev', 'CASCADE_RUN_STATUS_RUNNING', 1, ?, ?, '', 0, '')`, row.id, row.k, row.raw); err != nil {
			t.Fatal(err)
		}
	}
	MarkCascadeUserCanceled("cid-mem-cancel")

	watcher := newConvWatcher(pm, dbPath)
	watcher.brainDir = brainDir
	if _, err := watcher.pollOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(15 * time.Millisecond)
	if _, err := db.Exec(`UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0`); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(dbPath, future, future)
	sent, err := watcher.pollOnce(context.Background())
	if err != nil || sent != 0 || pushed.Load() != 0 {
		t.Fatalf("expected 0 pushes on canceled turns, got sent=%d pushed=%d err=%v", sent, pushed.Load(), err)
	}
}

func TestPushSettings_MobileDefaultSilentAndMute(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())
	restore := netprobe.EnableTestLoopback()
	defer restore()

	pm := newPushManager()
	pm.statePath = filepath.Join(t.TempDir(), "server_push.json")
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSec := make([]byte, 16)
	_, _ = rand.Read(authSec)

	var msgs []PushMessage
	var mu sync.Mutex
	pushMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		plain := decryptRFC8291ForTest(t, uaPriv, authSec, rawBody)
		var m PushMessage
		_ = json.Unmarshal(plain, &m)
		mu.Lock()
		msgs = append(msgs, m)
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushMock.Close()
	pm.httpClient = pushMock.Client()

	ep := pushMock.URL + "/push/mobile1"
	mobUA := "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36"
	if _, err := pm.Subscribe(context.Background(), PushSubscription{
		Endpoint:  ep,
		P256dh:    base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
		Auth:      base64.RawURLEncoding.EncodeToString(authSec),
		UserAgent: mobUA,
	}); err != nil {
		t.Fatal(err)
	}

	view, err := pm.GetSettings(ep, mobUA)
	if err != nil {
		t.Fatal(err)
	}
	if !view.Enabled || !view.IsMobile || !view.DeviceSilent || !view.SilentMobile || view.DeviceMuted {
		t.Fatalf("expected mobile default silent=true, muted=false, enabled=true; got %+v", view)
	}

	pm.SendAll(context.Background(), PushMessage{Title: "Hello", Body: "Mobile silent check", Tag: "t1"})
	mu.Lock()
	if len(msgs) != 1 || msgs[0].Silent == nil || !*msgs[0].Silent {
		mu.Unlock()
		t.Fatalf("expected silent=true push on mobile default, got %+v", msgs)
	}
	msgs = nil
	mu.Unlock()

	muted := true
	if _, err := pm.UpdateSettings(ep, mobUA, nil, nil, nil, &muted, nil); err != nil {
		t.Fatal(err)
	}
	pm.SendAll(context.Background(), PushMessage{Title: "Muted", Body: "Should skip", Tag: "t2"})
	mu.Lock()
	if len(msgs) != 0 {
		mu.Unlock()
		t.Fatalf("expected 0 pushes while deviceMuted=true, got %+v", msgs)
	}
	mu.Unlock()
}

func TestPushTestRoute_SingleDeviceOnlyAndMenuBell(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())
	restore := netprobe.EnableTestLoopback()
	defer restore()

	srv := NewServer(Config{})
	pm := srv.getPushManager()
	pm.statePath = filepath.Join(t.TempDir(), "server_push.json")
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSec := make([]byte, 16)
	_, _ = rand.Read(authSec)

	var gotPaths []string
	var decrypted []PushMessage
	var mu sync.Mutex
	pushMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		plain := decryptRFC8291ForTest(t, uaPriv, authSec, rawBody)
		var m PushMessage
		_ = json.Unmarshal(plain, &m)
		mu.Lock()
		gotPaths = append(gotPaths, r.URL.Path)
		decrypted = append(decrypted, m)
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushMock.Close()
	pm.httpClient = pushMock.Client()

	epPhone := pushMock.URL + "/push/phone"
	epDesk := pushMock.URL + "/push/desktop"
	pubB64 := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	authB64 := base64.RawURLEncoding.EncodeToString(authSec)
	_, _ = pm.Subscribe(context.Background(), PushSubscription{Endpoint: epPhone, P256dh: pubB64, Auth: authB64, IsMobile: true})
	_, _ = pm.Subscribe(context.Background(), PushSubscription{Endpoint: epDesk, P256dh: pubB64, Auth: authB64, IsMobile: false})

	// 1. Missing endpoint must fail closed with 400 (never broadcast to all devices)
	rrBad := httptest.NewRecorder()
	srv.handleServerPushAPI(rrBad, httptest.NewRequest(http.MethodPost, "/api/server/push/test", strings.NewReader(`{}`)), "/api/server/push/test")
	if rrBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when endpoint omitted on test push, got %d (%s)", rrBad.Code, rrBad.Body.String())
	}

	// 2. Test push with phone endpoint must ONLY hit /push/phone and carry ForceShow=true
	rrPhone := httptest.NewRecorder()
	srv.handleServerPushAPI(rrPhone, httptest.NewRequest(http.MethodPost, "/api/server/push/test", strings.NewReader(`{"endpoint":"`+epPhone+`"}`)), "/api/server/push/test")
	if rrPhone.Code != http.StatusOK {
		t.Fatalf("expected 200 on single-device test push, got %d (%s)", rrPhone.Code, rrPhone.Body.String())
	}
	mu.Lock()
	if len(gotPaths) != 1 || gotPaths[0] != "/push/phone" || len(decrypted) != 1 || !decrypted[0].ForceShow {
		mu.Unlock()
		t.Fatalf("expected ForceShow test push ONLY on /push/phone, got paths=%v msgs=%+v", gotPaths, decrypted)
	}
	mu.Unlock()

	// 3. Per-device settings on phone must NOT affect desktop settings
	muted := true
	silentOff := false
	if _, err := pm.UpdateSettings(epPhone, "Mobile", nil, nil, nil, &muted, &silentOff); err != nil {
		t.Fatal(err)
	}
	deskView, err := pm.GetSettings(epDesk, "Mozilla/5.0 (X11; Linux x86_64)")
	if err != nil {
		t.Fatal(err)
	}
	if deskView.DeviceMuted || deskView.DeviceSilent {
		t.Fatalf("phone settings mutated desktop device view: %+v", deskView)
	}

	// 4. Notification bell script anchors beside suite-turbo-topbar-wrapper, colorless SVG, no global toggles, no focus outline
	js := buildServerNotificationJS()
	if !strings.Contains(js, "suite-turbo-topbar-wrapper") || !strings.Contains(js, "agy-notif-topbar-wrapper") || !strings.Contains(js, "no-focus-ring") {
		t.Fatalf("expected notification bell beside suite-turbo-topbar-wrapper without focus outline")
	}
	if strings.Contains(js, `\uD83D\uDD14`) || strings.Contains(js, "left:88px") || strings.Contains(js, "Server Push Alerts") || strings.Contains(js, "silentMobile") {
		t.Fatalf("expected monochrome gray SVG bell and purely per-device toggles")
	}
	sw := buildServiceWorkerJS()
	if !strings.Contains(sw, "if (focusedHere && !data.forceShow)") {
		t.Fatalf("sw.js must show test notifications even when PWA tab is focused")
	}
}
