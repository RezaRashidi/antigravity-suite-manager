package sharegw

import (
	"encoding/json"
	"net/http"
	"strings"
)

// PushSettingsView describes sanitized Web Push & mobile silent preferences for UI controls.
type PushSettingsView struct {
	OK              bool `json:"ok"`
	Enabled         bool `json:"enabled"`
	SilentMobile    bool `json:"silentMobile"`
	SilentDesktop   bool `json:"silentDesktop"`
	SubscribedCount int  `json:"subscribedCount"`
	HasDeviceSub    bool `json:"hasDeviceSub"`
	DeviceMuted     bool `json:"deviceMuted"`
	DeviceSilent    bool `json:"deviceSilent"`
	IsMobile        bool `json:"isMobile"`
}

func isMobileUserAgent(ua string) bool {
	u := strings.ToLower(ua)
	return strings.Contains(u, "android") ||
		strings.Contains(u, "iphone") ||
		strings.Contains(u, "ipad") ||
		strings.Contains(u, "ipod") ||
		strings.Contains(u, "mobile")
}

func (pm *pushManager) resolveGlobalEnabledLocked() bool {
	if pm.enabled != nil {
		return *pm.enabled
	}
	return true
}

func (pm *pushManager) resolveDefaultSilentLocked(isMobile bool) bool {
	if isMobile {
		if pm.silentMobile != nil {
			return *pm.silentMobile
		}
		return true
	}
	if pm.silentDesktop != nil {
		return *pm.silentDesktop
	}
	return false
}

func (pm *pushManager) effectiveSubSilentLocked(sub PushSubscription) bool {
	if sub.Silent != nil {
		return *sub.Silent
	}
	return pm.resolveDefaultSilentLocked(sub.IsMobile || isMobileUserAgent(sub.UserAgent))
}

// GetSettings returns global and optional per-endpoint Web Push notification preferences.
func (pm *pushManager) GetSettings(endpoint, ua string) (PushSettingsView, error) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if err := pm.ensureLoadedLocked(); err != nil {
		return PushSettingsView{}, err
	}
	isMob := isMobileUserAgent(ua)
	view := PushSettingsView{
		OK:              true,
		Enabled:         pm.resolveGlobalEnabledLocked(),
		SilentMobile:    pm.resolveDefaultSilentLocked(true),
		SilentDesktop:   pm.resolveDefaultSilentLocked(false),
		SubscribedCount: len(pm.subs),
		DeviceSilent:    pm.resolveDefaultSilentLocked(isMob),
		IsMobile:        isMob,
	}
	ep := strings.TrimSpace(endpoint)
	if ep != "" {
		for _, sub := range pm.subs {
			if sub.Endpoint == ep {
				view.HasDeviceSub = true
				view.DeviceMuted = sub.Muted
				view.IsMobile = sub.IsMobile || isMobileUserAgent(sub.UserAgent)
				view.DeviceSilent = pm.effectiveSubSilentLocked(sub)
				break
			}
		}
	}
	return view, nil
}

// UpdateSettings updates global Web Push flags and/or the caller device's mute/silent overrides atomically.
func (pm *pushManager) UpdateSettings(endpoint, ua string, enabled, silentMobile, silentDesktop, deviceMuted, deviceSilent *bool) (PushSettingsView, error) {
	pm.mu.Lock()
	if err := pm.ensureLoadedLocked(); err != nil {
		pm.mu.Unlock()
		return PushSettingsView{}, err
	}
	if enabled != nil {
		v := *enabled
		pm.enabled = &v
	}
	if silentMobile != nil {
		v := *silentMobile
		pm.silentMobile = &v
	}
	if silentDesktop != nil {
		v := *silentDesktop
		pm.silentDesktop = &v
	}
	ep := strings.TrimSpace(endpoint)
	if ep != "" && (deviceMuted != nil || deviceSilent != nil) {
		for i := range pm.subs {
			if pm.subs[i].Endpoint == ep {
				if deviceMuted != nil {
					pm.subs[i].Muted = *deviceMuted
				}
				if deviceSilent != nil {
					v := *deviceSilent
					pm.subs[i].Silent = &v
				}
				break
			}
		}
	}
	if err := pm.saveLocked(); err != nil {
		pm.mu.Unlock()
		return PushSettingsView{}, err
	}
	pm.mu.Unlock()
	return pm.GetSettings(ep, ua)
}

func (pm *pushManager) handleSettingsHTTP(w http.ResponseWriter, r *http.Request) {
	ua := r.Header.Get("User-Agent")
	switch r.Method {
	case http.MethodGet:
		ep := r.URL.Query().Get("endpoint")
		view, err := pm.GetSettings(ep, ua)
		if err != nil {
			http.Error(w, `{"error":"failed to load notification settings"}`, http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(view)
	case http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, 8*1024)
		var req struct {
			Endpoint      string `json:"endpoint"`
			Enabled       *bool  `json:"enabled,omitempty"`
			SilentMobile  *bool  `json:"silentMobile,omitempty"`
			SilentDesktop *bool  `json:"silentDesktop,omitempty"`
			DeviceMuted   *bool  `json:"deviceMuted,omitempty"`
			DeviceSilent  *bool  `json:"deviceSilent,omitempty"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, `{"error":"invalid JSON"}`, http.StatusBadRequest)
			return
		}
		view, err := pm.UpdateSettings(req.Endpoint, ua, req.Enabled, req.SilentMobile, req.SilentDesktop, req.DeviceMuted, req.DeviceSilent)
		if err != nil {
			http.Error(w, `{"error":"failed to save notification settings"}`, http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(view)
	default:
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
	}
}
