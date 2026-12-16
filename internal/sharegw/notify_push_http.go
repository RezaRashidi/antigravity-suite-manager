package sharegw

import (
	"encoding/json"
	"net/http"
	"strings"
)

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
			IsMobile bool   `json:"isMobile"`
			Silent   *bool  `json:"silent,omitempty"`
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
			IsMobile:  req.IsMobile,
			Silent:    req.Silent,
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
		r.Body = http.MaxBytesReader(w, r.Body, 8*1024)
		var req struct {
			Endpoint string `json:"endpoint"`
			All      bool   `json:"all"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		testMsg := PushMessage{
			Title:     "Antigravity Notifications Ready",
			Body:      "Server Mode Web Push is connected on this device.",
			URL:       "/",
			Tag:       "agy-push-test",
			ForceShow: true,
		}
		var sent, removed, failed int
		if ep := strings.TrimSpace(req.Endpoint); ep != "" {
			var found bool
			sent, removed, failed, found = pm.SendToEndpoint(r.Context(), ep, testMsg)
			if !found {
				http.Error(w, `{"error":"device subscription not found"}`, http.StatusNotFound)
				return
			}
		} else if req.All {
			sent, removed, failed = pm.SendAll(r.Context(), testMsg)
		} else {
			http.Error(w, `{"error":"endpoint required for single-device test push"}`, http.StatusBadRequest)
			return
		}
		ok := sent > 0 && failed == 0
		if !ok {
			w.WriteHeader(http.StatusBadGateway)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      ok,
			"sent":    sent,
			"removed": removed,
			"failed":  failed,
		})

	default:
		http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
	}
}
