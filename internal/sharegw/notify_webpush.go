package sharegw

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

const (
	maxPushSubscriptions = 32
	maxPushPayloadBytes  = 3072
)

// PushSubscription represents a browser Web Push subscription endpoint and keys.
type PushSubscription struct {
	Endpoint  string `json:"endpoint"`
	P256dh    string `json:"p256dh"`
	Auth      string `json:"auth"`
	UserAgent string `json:"userAgent,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
	IsMobile  bool   `json:"isMobile,omitempty"`
	Muted     bool   `json:"muted,omitempty"`
	Silent    *bool  `json:"silent,omitempty"`
}

// PushMessage defines notification content pushed via Web Push.
type PushMessage struct {
	Title  string `json:"title"`
	Body   string `json:"body"`
	URL    string `json:"url"`
	Tag    string `json:"tag,omitempty"`
	Silent *bool  `json:"silent,omitempty"`
}

type pushDiskDoc struct {
	VAPIDPublicKey  string             `json:"vapidPublicKey"`
	VAPIDPrivateKey string             `json:"vapidPrivateKey"`
	Enabled         *bool              `json:"enabled,omitempty"`
	SilentMobile    *bool              `json:"silentMobile,omitempty"`
	SilentDesktop   *bool              `json:"silentDesktop,omitempty"`
	Subscriptions   []PushSubscription `json:"subscriptions"`
}

type pushManager struct {
	mu            sync.RWMutex
	loaded        bool
	pubB64        string
	privKey       *ecdsa.PrivateKey
	enabled       *bool
	silentMobile  *bool
	silentDesktop *bool
	subs          []PushSubscription
	httpClient    *http.Client
	statePath     string
}

func newPushManager() *pushManager {
	return &pushManager{}
}

func (pm *pushManager) filePath() string {
	if pm.statePath != "" {
		return pm.statePath
	}
	return filepath.Join(paths.ConfigDir(), "server_push.json")
}

func (pm *pushManager) client() *http.Client {
	pm.mu.RLock()
	hc := pm.httpClient
	pm.mu.RUnlock()
	if hc != nil {
		return hc
	}
	return netprobe.NewSafeHTTPClient(15 * time.Second)
}

func (pm *pushManager) ensureLoadedLocked() error {
	if pm.loaded {
		return nil
	}
	fp := pm.filePath()
	raw, err := os.ReadFile(fp)
	if err == nil {
		var doc pushDiskDoc
		if jErr := json.Unmarshal(raw, &doc); jErr == nil && doc.VAPIDPrivateKey != "" {
			if privBytes, dErr := decodeBase64Flexible(doc.VAPIDPrivateKey); dErr == nil {
				if priv, pubB64, kErr := ecdsaKeyFromRawScalar(privBytes); kErr == nil {
					pm.privKey = priv
					pm.pubB64 = pubB64
					pm.enabled = doc.Enabled
					pm.silentMobile = doc.SilentMobile
					pm.silentDesktop = doc.SilentDesktop
					pm.subs = append([]PushSubscription{}, doc.Subscriptions...)
					pm.loaded = true
					return nil
				}
			}
		}
	}
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	ecdhPriv, err := priv.ECDH()
	if err != nil {
		return err
	}
	pm.privKey = priv
	pm.pubB64 = base64.RawURLEncoding.EncodeToString(ecdhPriv.PublicKey().Bytes())
	pm.subs = nil
	pm.loaded = true
	return pm.saveLocked()
}

func (pm *pushManager) saveLocked() error {
	if pm.privKey == nil {
		return nil
	}
	ecdhPriv, err := pm.privKey.ECDH()
	if err != nil {
		return err
	}
	doc := pushDiskDoc{
		VAPIDPublicKey:  pm.pubB64,
		VAPIDPrivateKey: base64.RawURLEncoding.EncodeToString(ecdhPriv.Bytes()),
		Enabled:         pm.enabled,
		SilentMobile:    pm.silentMobile,
		SilentDesktop:   pm.silentDesktop,
		Subscriptions:   pm.subs,
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(pm.filePath(), data, 0o600)
}

func (pm *pushManager) PublicKey() (string, int, error) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if err := pm.ensureLoadedLocked(); err != nil {
		return "", 0, err
	}
	return pm.pubB64, len(pm.subs), nil
}

func (pm *pushManager) SubscriptionCount() int {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if err := pm.ensureLoadedLocked(); err != nil {
		return 0
	}
	return len(pm.subs)
}

func validatePushSubscription(ctx context.Context, sub PushSubscription) error {
	if len(sub.Endpoint) < 8 || len(sub.Endpoint) > 2048 {
		return errors.New("invalid push endpoint length")
	}
	if err := netprobe.ValidatePublicHTTPSURL(ctx, sub.Endpoint); err != nil {
		return fmt.Errorf("invalid push endpoint: %w", err)
	}
	p256Bytes, err := decodeBase64Flexible(sub.P256dh)
	if err != nil || len(p256Bytes) != 65 || p256Bytes[0] != 0x04 {
		return errors.New("invalid p256dh key")
	}
	if _, err := ecdh.P256().NewPublicKey(p256Bytes); err != nil {
		return errors.New("invalid p256dh curve point")
	}
	authBytes, err := decodeBase64Flexible(sub.Auth)
	if err != nil || len(authBytes) != 16 {
		return errors.New("invalid auth secret")
	}
	return nil
}

func (pm *pushManager) Subscribe(ctx context.Context, sub PushSubscription) (int, error) {
	sub.Endpoint = strings.TrimSpace(sub.Endpoint)
	if err := validatePushSubscription(ctx, sub); err != nil {
		return 0, err
	}
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if err := pm.ensureLoadedLocked(); err != nil {
		return 0, err
	}
	sub.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	sub.IsMobile = sub.IsMobile || isMobileUserAgent(sub.UserAgent)
	for i := range pm.subs {
		if pm.subs[i].Endpoint == sub.Endpoint {
			sub.Muted = pm.subs[i].Muted
			if sub.Silent == nil {
				sub.Silent = pm.subs[i].Silent
			}
			pm.subs[i] = sub
			return len(pm.subs), pm.saveLocked()
		}
	}
	if len(pm.subs) >= maxPushSubscriptions {
		pm.subs = append(pm.subs[1:], sub)
	} else {
		pm.subs = append(pm.subs, sub)
	}
	return len(pm.subs), pm.saveLocked()
}

func (pm *pushManager) Unsubscribe(endpoint string) (int, error) {
	ep := strings.TrimSpace(endpoint)
	if ep == "" {
		return 0, errors.New("missing endpoint")
	}
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if err := pm.ensureLoadedLocked(); err != nil {
		return 0, err
	}
	filtered := make([]PushSubscription, 0, len(pm.subs))
	for _, s := range pm.subs {
		if s.Endpoint != ep {
			filtered = append(filtered, s)
		}
	}
	pm.subs = filtered
	return len(pm.subs), pm.saveLocked()
}

func (pm *pushManager) SendAll(ctx context.Context, msg PushMessage) (sent, removed, failed int) {
	msg.Title = truncateClean(redact.Text(msg.Title), 90)
	msg.Body = truncateClean(redact.Text(msg.Body), 180)
	if msg.Title == "" {
		msg.Title = "Antigravity"
	}
	if msg.URL == "" || !strings.HasPrefix(msg.URL, "/") {
		msg.URL = "/"
	}

	pm.mu.Lock()
	if err := pm.ensureLoadedLocked(); err != nil {
		pm.mu.Unlock()
		return 0, 0, 1
	}
	if !pm.resolveGlobalEnabledLocked() {
		pm.mu.Unlock()
		return 0, 0, 0
	}
	priv := pm.privKey
	pubB64 := pm.pubB64
	subs := append([]PushSubscription{}, pm.subs...)
	subSilent := make([]bool, len(subs))
	for i, s := range subs {
		if msg.Silent != nil {
			subSilent[i] = *msg.Silent
		} else {
			subSilent[i] = pm.effectiveSubSilentLocked(s)
		}
	}
	pm.mu.Unlock()
	if len(subs) == 0 {
		return 0, 0, 0
	}

	cli := pm.client()
	var expired []string
	for idx, sub := range subs {
		if sub.Muted {
			continue
		}
		if err := validatePushSubscription(ctx, sub); err != nil {
			failed++
			continue
		}
		devMsg := msg
		sVal := subSilent[idx]
		devMsg.Silent = &sVal
		devPayload, _ := json.Marshal(devMsg)
		body, err := encryptWebPush(sub.P256dh, sub.Auth, devPayload)
		if err != nil {
			failed++
			continue
		}
		jwtTok, err := buildVAPIDJWT(priv, sub.Endpoint)
		if err != nil {
			failed++
			continue
		}
		reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
		if err != nil {
			cancel()
			failed++
			continue
		}
		req.Header.Set("Content-Encoding", "aes128gcm")
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("TTL", "2419200")
		req.Header.Set("Urgency", "high")
		req.Header.Set("Authorization", "vapid t="+jwtTok+", k="+pubB64)
		resp, err := cli.Do(req)
		cancel()
		if err != nil {
			failed++
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
			expired = append(expired, sub.Endpoint)
			removed++
			continue
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			sent++
		} else {
			failed++
		}
	}
	if len(expired) > 0 {
		for _, ep := range expired {
			_, _ = pm.Unsubscribe(ep)
		}
	}
	return sent, removed, failed
}

func truncateClean(s string, max int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}

func (s *Server) getPushManager() *pushManager {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pushMgr == nil {
		s.pushMgr = newPushManager()
	}
	return s.pushMgr
}

func (s *Server) handleServerPushAPI(w http.ResponseWriter, r *http.Request, trimmedPath string) {
	pm := s.getPushManager()
	w.Header().Set("Content-Type", "application/json")
	switch trimmedPath {
	case "/api/server/push/vapid-key":
		if r.Method != http.MethodGet {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		pub, count, err := pm.PublicKey()
		if err != nil {
			http.Error(w, `{"error":"failed to load VAPID key"}`, http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":              true,
			"publicKey":       pub,
			"subscribedCount": count,
		})

	case "/api/server/push/subscribe":
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
		var req struct {
			Endpoint string `json:"endpoint"`
			Keys     struct {
				P256dh string `json:"p256dh"`
				Auth   string `json:"auth"`
			} `json:"keys"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, `{"error":"invalid subscription JSON"}`, http.StatusBadRequest)
			return
		}
		count, err := pm.Subscribe(r.Context(), PushSubscription{
			Endpoint:  req.Endpoint,
			P256dh:    req.Keys.P256dh,
			Auth:      req.Keys.Auth,
			UserAgent: truncateClean(r.Header.Get("User-Agent"), 120),
		})
		if err != nil {
			http.Error(w, `{"error":"invalid subscription payload"}`, http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "count": count})

	case "/api/server/push/unsubscribe":
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 8*1024)
		var req struct {
			Endpoint string `json:"endpoint"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, `{"error":"invalid JSON"}`, http.StatusBadRequest)
			return
		}
		count, err := pm.Unsubscribe(req.Endpoint)
		if err != nil {
			http.Error(w, `{"error":"invalid endpoint"}`, http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "count": count})

	case "/api/server/push/settings":
		pm.handleSettingsHTTP(w, r)

	case "/api/server/push/test":
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		sent, removed, failed := pm.SendAll(r.Context(), PushMessage{
			Title: "Antigravity Notifications Ready",
			Body:  "Server Mode Web Push is connected and working.",
			URL:   "/",
			Tag:   "agy-push-test",
		})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      true,
			"sent":    sent,
			"removed": removed,
			"failed":  failed,
		})

	default:
		http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
	}
}
