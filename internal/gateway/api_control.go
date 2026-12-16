package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func (d *DaemonServer) registerControlRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/multi-account/state", d.handleAccountState)
	mux.HandleFunc("/api/multi-account/accounts", d.handleAccountState)
	mux.HandleFunc("/api/multi-account/bind", d.handleAccountBind)
	mux.HandleFunc("/api/multi-account/set-active", d.handleAccountSetActive)
	mux.HandleFunc("/api/multi-account/switch", d.handleAccountSetActive)
	mux.HandleFunc("/api/multi-account/sync-catalog", d.handleSyncCatalog)
	mux.HandleFunc("/api/multi-account/set-shared", d.handleAccountShared)
	mux.HandleFunc("/api/multi-account/smart-switch", d.handleSmartSwitch)
	mux.HandleFunc("/api/multi-account/set-primary", d.handleAccountPrimary)
	mux.HandleFunc("/api/multi-account/primary", d.handleAccountPrimary)
	mux.HandleFunc("/api/multi-account/reorder", d.handleAccountOrder)
	mux.HandleFunc("/api/multi-account/order", d.handleAccountOrder)
	mux.HandleFunc("/api/multi-account/refresh", d.handleAccountRefresh)
	mux.HandleFunc("/api/multi-account/remove", d.handleAccountRemove)
	mux.HandleFunc("/api/multi-account/failover-policy", d.handlePolicyUpdate)
	mux.HandleFunc("/api/multi-account/policy", d.handlePolicyUpdate)
	mux.HandleFunc("/api/multi-account/events", d.handleUIEvents)
	mux.HandleFunc("/api/multi-account/errors", d.handleErrorRecords)
	mux.HandleFunc("/ui_bundle.js", d.handleMultiAccountBundleJS)
	mux.HandleFunc("/api/multi-account/bundle.js", d.handleMultiAccountBundleJS)
}

func findAccountInSnapshot(snap accounts.Snapshot, email string) *accounts.Account {
	for i := range snap.Accounts {
		if strings.EqualFold(snap.Accounts[i].Email, email) {
			a := snap.Accounts[i]
			return &a
		}
	}
	return nil
}

func isProviderAddonEnabledFor(patches map[string]bool, provider string) bool {
	if len(patches) == 0 {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "codex_oauth", "openai_api_key", "codex":
		if v, exists := patches["codex"]; exists {
			return v
		}
	case "gemini_api_key":
		if v, exists := patches["gemini_key"]; exists {
			return v
		}
	case "custom_endpoint":
		if v, exists := patches["models"]; exists {
			return v
		}
	}
	return true
}

func (d *DaemonServer) handleAccountState(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Has("refresh") {
		force := r.URL.Query().Get("force") == "1"
		em := r.URL.Query().Get("email")
		if r.URL.Query().Get("wait") == "1" {
			_, _ = accounts.SyncNativeAccounts()
			accounts.InvalidateCache()
			d.refreshNonGoogleAccounts(r.Context(), em)
			if em != "" {
				_, _ = accounts.RefreshAccount(em, force)
			} else {
				_, _ = accounts.RefreshAll(force)
			}
			accounts.InvalidateCache()
		} else {
			go func(target string, f bool) {
				_, _ = accounts.SyncNativeAccounts()
				accounts.InvalidateCache()
				d.refreshNonGoogleAccounts(context.Background(), target)
				if target != "" {
					_, _ = accounts.RefreshAccount(target, f)
				} else {
					_, _ = accounts.RefreshAll(f)
				}
				accounts.InvalidateCache()
			}(em, force)
		}
	}
	snap := d.accountsLoad()
	patches := cachedInstalledPatches()
	w.Header().Set("Cache-Control", "no-store")
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":              true,
		"router_online":   true,
		"accounts":        snap.Accounts,
		"bindings":        snap.Bindings,
		"policy":          snap.RouterPolicy,
		"order":           snap.Order,
		"shared_app_ide":  snap.SharedAppIde,
		"patches_enabled": patches,
		"active_default":  snap.ActiveDefault,
		"active_app":      snap.ActiveApp,
		"active_ide":      snap.ActiveIde,
	})
}

func (d *DaemonServer) handleAccountBind(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	email := strField(m, "email")
	cid := strField(m, "cascadeId")
	model := strField(m, "model")
	force, _ := boolField(m, "force")
	snap := d.accountsLoad()
	var switched *accounts.Account
	if cid != "" && email != "" {
		acc := findAccountInSnapshot(snap, email)
		if acc != nil && !force && acc.LicenseStatus != "" && acc.LicenseStatus != "ok" {
			// Check whether another healthy account exists before skipping
			hasHealthy := false
			for _, candidate := range snap.Accounts {
				if candidate.LicenseStatus == "" || candidate.LicenseStatus == "ok" {
					hasHealthy = true
					break
				}
			}
			if hasHealthy {
				writeJSONDaemon(w, http.StatusOK, map[string]any{
					"ok":             false,
					"skipped":        true,
					"unhealthy":      true,
					"reason":         acc.LicenseStatus,
					"message":        acc.LicenseMessage,
					"active_account": snap.ActiveDefault,
				})
				return
			}
		}
		if err := accounts.SetChatBinding(cid, email, model); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		isDraft := cid == "" || cid == "default" || cid == "__default__" || strings.HasPrefix(cid, "draft_") || strings.HasPrefix(cid, "chat_")
		setGlobal, _ := boolField(m, "setGlobalActive")
		rememberDef, _ := boolField(m, "rememberDefault")
		if activeFlag, okAct := boolField(m, "active"); okAct && activeFlag {
			setGlobal = true
		}
		if isDraft || setGlobal {
			_ = accounts.SetActiveTarget(email, "both")
		} else if rememberDef {
			_ = accounts.SetActiveTarget(email, "app")
		}
		accounts.InvalidateCache()
		snap = d.accountsLoad()
		switched = findAccountInSnapshot(snap, email)
	}
	isBootSync, _ := boolField(m, "isBootSync")
	lsInFlight := !isBootSync && email != "" && d.refreshLSModelsAsync()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":                true,
		"account":           switched,
		"active_default":    snap.ActiveDefault,
		"lsRefreshInFlight": lsInFlight,
	})
}

func (d *DaemonServer) handleAccountSetActive(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	email := strField(m, "email")
	target := strField(m, "target")
	cid := strField(m, "cascadeId")
	model := strField(m, "model")
	if email == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "email is required"})
		return
	}
	if target != "app" && target != "ide" {
		target = "both"
	}
	snap := d.accountsLoad()
	acc := findAccountInSnapshot(snap, email)
	if acc != nil && !isProviderAddonEnabledFor(cachedInstalledPatches(), acc.Provider) {
		writeJSONDaemon(w, http.StatusForbidden, map[string]any{
			"ok":            false,
			"skipped":       true,
			"addonDisabled": true,
			"reason":        "addon_disabled",
			"error":         "Provider patch is disabled. Enable it in Patches & Updates first.",
		})
		return
	}
	if err := accounts.SetActiveTarget(email, target); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if cid != "" {
		_ = accounts.SetChatBinding(cid, email, model)
	}
	accounts.InvalidateCache()
	after := d.accountsLoad()
	switched := findAccountInSnapshot(after, email)
	lsInFlight := d.refreshLSModelsAsync()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":                true,
		"account":           switched,
		"accounts":          after.Accounts,
		"shared_app_ide":    after.SharedAppIde,
		"active_default":    after.ActiveDefault,
		"active_app":        after.ActiveApp,
		"active_ide":        after.ActiveIde,
		"lsRefreshInFlight": lsInFlight,
	})
}

func (d *DaemonServer) handleSyncCatalog(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	email := strField(m, "email")
	snap := d.accountsLoad()
	if email == "" {
		if cid := strField(m, "cascadeId"); cid != "" && snap.Bindings != nil {
			if raw, exists := snap.Bindings[cid]; exists {
				switch v := raw.(type) {
				case string:
					email = v
				case map[string]any:
					email, _ = v["email"].(string)
				}
			}
		}
	}
	if email != "" && email != "Primary (Native)" {
		target := "app"
		if strField(m, "target") == "ide" {
			target = "ide"
		}
		_ = accounts.SetActiveTarget(email, target)
		accounts.InvalidateCache()
		snap = d.accountsLoad()
	}
	refreshed := email != "" && d.refreshLSModelsSync(r.Context())
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"email":     email,
		"refreshed": refreshed,
		"account":   findAccountInSnapshot(snap, email),
	})
}

func (d *DaemonServer) handleAccountShared(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	sh, _ := boolField(m, "shared")
	if err := accounts.SetSharedAppIde(sh); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	snap := d.accountsLoad()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":             true,
		"shared_app_ide": snap.SharedAppIde,
		"active_default": snap.ActiveDefault,
		"active_app":     snap.ActiveApp,
		"active_ide":     snap.ActiveIde,
	})
}

func (d *DaemonServer) handleSmartSwitch(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	target := strField(m, "target")
	snap := d.accountsLoad()
	prev := snap.ActiveDefault
	if target == "ide" && snap.ActiveIde != "" {
		prev = snap.ActiveIde
	} else if target == "app" && snap.ActiveApp != "" {
		prev = snap.ActiveApp
	}
	picked, err := accounts.SmartSwitchTarget(target)
	if err != nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if picked != "" && picked != prev {
		d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: prev, ToAccount: picked, Reason: "smart_switch"})
	}
	accounts.InvalidateCache()
	after := d.accountsLoad()
	_ = d.refreshLSModelsAsync()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":             true,
		"email":          picked,
		"from":           prev,
		"shared_app_ide": after.SharedAppIde,
		"active_default": after.ActiveDefault,
		"active_app":     after.ActiveApp,
		"active_ide":     after.ActiveIde,
	})
}

func (d *DaemonServer) handleAccountPrimary(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	if err := accounts.SetPrimary(strField(m, "email")); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "accounts": d.accountsLoad().Accounts})
}

func (d *DaemonServer) handleAccountOrder(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	rawOrd, okArr := m["order"].([]any)
	if !okArr {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "order array required"})
		return
	}
	order := make([]string, 0, len(rawOrd))
	for _, x := range rawOrd {
		if s, ok := x.(string); ok && strings.TrimSpace(s) != "" {
			order = append(order, strings.TrimSpace(s))
		}
	}
	fp := filepath.Join(accounts.AccountsDir(), "account_order.json")
	raw, _ := json.MarshalIndent(order, "", "  ")
	if err := safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "order": order, "accounts": d.accountsLoad().Accounts})
}

func (d *DaemonServer) handleAccountRefresh(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	em := strField(m, "email")
	d.refreshNonGoogleAccounts(r.Context(), em)
	var snap accounts.Snapshot
	if em != "" {
		snap, _ = accounts.RefreshAccount(em, true)
	} else {
		snap, _ = accounts.RefreshAll(true)
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "accounts": snap.Accounts})
}

func (d *DaemonServer) handleAccountRemove(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	if err := accounts.Remove(strField(m, "email")); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "accounts": d.accountsLoad().Accounts})
}

func (d *DaemonServer) handlePolicyUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		pol := accounts.ReadRouterPolicy()
		w.Header().Set("Cache-Control", "no-store")
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok":                     true,
			"failoverPolicy":         pol.FailoverPolicy,
			"allowPaidKeyFailover":   pol.AllowPaidKeyFailover,
			"backgroundModelRouting": pol.BackgroundModelRouting,
			"workloadDistribution":   pol.WorkloadDistribution,
		})
		return
	}
	type policyUpdatePayload struct {
		accounts.RouterPolicy
		Policy string `json:"policy"`
	}
	payload := policyUpdatePayload{RouterPolicy: accounts.ReadRouterPolicy()}
	if !decodeJSONStrict(w, r, 512<<10, &payload, "invalid policy JSON") {
		return
	}
	if strings.TrimSpace(payload.Policy) != "" {
		payload.RouterPolicy.FailoverPolicy = strings.TrimSpace(payload.Policy)
	}
	if err := accounts.WriteRouterPolicy(payload.RouterPolicy); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	updated := accounts.ReadRouterPolicy()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":                     true,
		"failoverPolicy":         updated.FailoverPolicy,
		"allowPaidKeyFailover":   updated.AllowPaidKeyFailover,
		"backgroundModelRouting": updated.BackgroundModelRouting,
		"workloadDistribution":   updated.WorkloadDistribution,
	})
}

func (d *DaemonServer) handleUIEvents(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.ParseInt(strings.TrimSpace(r.URL.Query().Get("since")), 10, 64)
	events, latest := d.eventsSince(since)
	w.Header().Set("Cache-Control", "no-store")
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"events":    events,
		"seq":       latest,
		"latestSeq": latest,
	})
}

func (d *DaemonServer) handleErrorRecords(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	errID := q.Get("errorId")
	if errID == "" {
		errID = q.Get("id")
	}
	search := q.Get("search")
	if search == "" {
		search = q.Get("q")
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	recs := errlog.ReadRecent(errID, search, q.Get("model"), q.Get("category"), limit)
	w.Header().Set("Cache-Control", "no-store")
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "errors": recs, "count": len(recs)})
}

func (d *DaemonServer) handleMultiAccountBundleJS(w http.ResponseWriter, r *http.Request) {
	raw, err := d.admin().BuildMultiAccountBundleJS()
	if err != nil {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("// Bundle load failed"))
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}
