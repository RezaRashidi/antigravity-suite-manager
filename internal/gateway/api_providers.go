package gateway

import (
	"context"
	"net/http"
	"os"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func (d *DaemonServer) registerProviderRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/multi-account/login", d.handleGoogleLoginStart)
	mux.HandleFunc("/api/multi-account/login-status", d.handleGoogleLoginStatus)
	mux.HandleFunc("/api/multi-account/login/status", d.handleGoogleLoginStatus)
	mux.HandleFunc("/api/multi-account/login-complete", d.handleGoogleLoginComplete)
	mux.HandleFunc("/api/multi-account/add-provider", d.handleAddProvider)
	mux.HandleFunc("/api/multi-account/codex-login", d.handleCodexLoginStart)
	mux.HandleFunc("/api/multi-account/codex-login-status", d.handleCodexLoginStatus)
	mux.HandleFunc("/api/multi-account/codex-login-complete", d.handleCodexLoginComplete)
	mux.HandleFunc("/api/multi-account/codex-import-cli", d.handleCodexImportCLI)
	mux.HandleFunc("/api/multi-account/native-gemini-key", d.handleNativeGeminiKey)
	mux.HandleFunc("/api/multi-account/provider-context", d.handleProviderContext)
	mux.HandleFunc("/api/multi-account/ls-restart", d.handleLSRestart)
	mux.HandleFunc("/api/multi-account/proxy-status", d.handleProxyStatus)
	mux.HandleFunc("/api/multi-account/proxy-scan", d.handleProxyScan)
	mux.HandleFunc("/api/multi-account/proxy-test", d.handleProxyTest)
	mux.HandleFunc("/api/multi-account/proxy-config", d.handleProxyConfig)
}

func (d *DaemonServer) handleGoogleLoginStart(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	isRemote, _ := boolField(m, "remote")
	openBrowser := !isRemote
	if ob, ok := boolField(m, "openBrowser"); ok && !isRemote {
		openBrowser = ob
	}
	sess, err := accounts.StartGoogleOAuthSession(context.Background(), openBrowser)
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":          true,
		"remote":      isRemote,
		"sessionId":   sess.SessionID,
		"authUrl":     sess.AuthURL,
		"redirectUri": sess.RedirectURI,
		"status":      sess.Status,
	})
}

func (d *DaemonServer) handleGoogleLoginStatus(w http.ResponseWriter, r *http.Request) {
	sid := r.URL.Query().Get("sessionId")
	sess, ok := accounts.GetGoogleOAuthSession(sid)
	if !ok {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "status": "unknown", "error": "unknown session"})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"sessionId": sess.SessionID,
		"status":    sess.Status,
		"email":     sess.Email,
		"error":     sess.Error,
	})
}

func (d *DaemonServer) handleGoogleLoginComplete(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cb := strField(m, "callbackInput")
	if cb == "" {
		cb = strField(m, "url")
	}
	if cb == "" {
		cb = strField(m, "code")
	}
	email, err := accounts.CompleteGoogleOAuthSession(r.Context(), strField(m, "sessionId"), cb)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "email": email, "status": "success"})
}

func (d *DaemonServer) handleAddProvider(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	provider := strings.ToLower(strField(m, "provider"))
	label := strField(m, "label")
	apiKey := strField(m, "apiKey")
	baseURL := strField(m, "baseUrl")
	paidMetered, _ := boolField(m, "paidMetered")
	if provider == "openai_api_key" && apiKey == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "OpenAI API key is required"})
		return
	}
	if baseURL != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), baseURL); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	var discovered []string
	if apiKey != "" && (provider == "gemini_api_key" || provider == "openai_api_key") {
		if baseURL != "" || os.Getenv("ANTIGRAVITY_TEST") != "1" {
			mods, dErr := accounts.DiscoverProviderModels(r.Context(), nil, provider, baseURL, apiKey)
			if val, _ := boolField(m, "validate"); val && dErr != nil {
				writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": dErr.Error()})
				return
			}
			discovered = mods
		}
	}
	acc, err := accounts.SaveProviderAccount(provider, label, apiKey, baseURL, paidMetered)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	sets := map[string]any{}
	if len(discovered) > 0 {
		sets["available_models"] = discovered
		sets["model_count"] = len(discovered)
	}
	if cw, hasCw := m["contextWindow"].(float64); hasCw && cw > 0 {
		sets["context_window"] = int(cw)
	}
	if len(sets) > 0 {
		_ = accounts.UpdateAccountFieldOnDisk(acc.Email, func(doc map[string]any) bool {
			for k, v := range sets {
				doc[k] = v
			}
			return true
		})
	}
	if act, hasAct := boolField(m, "activate"); hasAct && act && acc.Email != "" {
		scope := strField(m, "target")
		if scope != "app" && scope != "ide" {
			scope = "both"
		}
		_ = accounts.SetActiveTarget(acc.Email, scope)
	}
	accounts.InvalidateCache()
	snap := d.accountsLoad()
	saved := findAccountInSnapshot(snap, acc.Email)
	if saved == nil {
		saved = &acc
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "account": saved})
}

func (d *DaemonServer) handleCodexLoginStart(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	label := strField(m, "label")
	activate := true
	if act, ok := boolField(m, "activate"); ok {
		activate = act
	}
	if syncMode, _ := boolField(m, "sync"); syncMode {
		acc, err := accounts.LoginCodexOAuth(r.Context(), accounts.CodexOAuthOptions{Label: label, Activate: activate})
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		accounts.InvalidateCache()
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "account": acc, "email": acc.Email})
		return
	}
	isRemote, _ := boolField(m, "remote")
	openBrowser := !isRemote
	if ob, ok := boolField(m, "openBrowser"); ok && !isRemote {
		openBrowser = ob
	}
	sess, err := accounts.StartCodexOAuthSession(openBrowser, accounts.CodexOAuthOptions{Label: label, Activate: activate})
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":           true,
		"remote":       isRemote,
		"sessionId":    sess.SessionID,
		"authUrl":      sess.AuthURL,
		"redirectUri":  sess.RedirectURI,
		"redirectPort": sess.RedirectPort,
		"status":       sess.Status,
	})
}

func (d *DaemonServer) handleCodexLoginStatus(w http.ResponseWriter, r *http.Request) {
	sid := r.URL.Query().Get("sessionId")
	sess, ok := accounts.GetCodexOAuthSession(sid)
	if !ok {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "status": "unknown", "error": "session not found"})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"sessionId": sess.SessionID,
		"status":    sess.Status,
		"email":     sess.Email,
		"error":     sess.Error,
		"account":   sess.Account,
	})
}

func (d *DaemonServer) handleCodexLoginComplete(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cb := strField(m, "callbackInput")
	if cb == "" {
		cb = strField(m, "url")
	}
	if cb == "" {
		cb = strField(m, "code")
	}
	acc, err := accounts.CompleteCodexOAuthSession(r.Context(), strField(m, "sessionId"), cb)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "email": acc.Email, "account": acc, "status": "success"})
}

func (d *DaemonServer) handleCodexImportCLI(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	acc, err := accounts.ImportCodexCLIAuth()
	if err != nil {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if act, ok := boolField(m, "activate"); ok && act && acc.Email != "" {
		scope := strField(m, "target")
		if scope != "app" && scope != "ide" {
			scope = "both"
		}
		_ = accounts.SetActiveTarget(acc.Email, scope)
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "account": acc})
}

func (d *DaemonServer) handleNativeGeminiKey(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		st, err := accounts.GetNativeGeminiApiKeyStatus(r.Context())
		if err != nil {
			writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "enabled": true, "supported": false, "configured": false, "maskedKey": "", "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, st)
		return
	}
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	action := strings.ToLower(strField(m, "action"))
	key := strField(m, "apiKey")
	if action == "clear" {
		key = ""
	}
	if err := accounts.SetNativeGeminiApiKey(r.Context(), key); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "configured": key != "", "restarted": false, "deferred": false})
}

func (d *DaemonServer) handleProviderContext(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	email := strField(m, "email")
	if email == "" {
		email = strField(m, "id")
	}
	if email == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Account email is required"})
		return
	}
	snap := d.accountsLoad()
	acc := findAccountInSnapshot(snap, email)
	if acc == nil {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": "Account not found"})
		return
	}
	if acc.Provider == "" || acc.Provider == "google_oauth" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Google OAuth accounts use global Context Target"})
		return
	}
	updates := map[string]any{}
	var deletes []string
	if cwRaw, hasCw := m["contextWindow"]; hasCw {
		cw := 0
		if f, ok := cwRaw.(float64); ok && f > 0 {
			cw = int(f)
			if cw < 8192 {
				cw = 8192
			} else if cw > 2000000 {
				cw = 2000000
			}
		}
		if cw > 0 {
			updates["context_window"] = cw
		} else {
			deletes = append(deletes, "context_window")
		}
	}
	if rsRaw, hasRs := m["reasoningSummary"]; hasRs {
		rs := strings.ToLower(strings.TrimSpace(strField(m, "reasoningSummary")))
		if rs == "" && rsRaw != nil {
			rs, _ = rsRaw.(string)
			rs = strings.ToLower(strings.TrimSpace(rs))
		}
		if rs == "auto" || rs == "detailed" || rs == "concise" {
			updates["reasoning_summary"] = rs
		} else {
			deletes = append(deletes, "reasoning_summary")
		}
	}
	if err := accounts.UpdateAccountFieldOnDisk(acc.Email, func(doc map[string]any) bool {
		for k, v := range updates {
			doc[k] = v
		}
		for _, k := range deletes {
			delete(doc, k)
		}
		return len(updates) > 0 || len(deletes) > 0
	}); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	after := d.accountsLoad()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "account": findAccountInSnapshot(after, acc.Email)})
}

func (d *DaemonServer) handleLSRestart(w http.ResponseWriter, r *http.Request) {
	ls := discoverLocalLS()
	if ls.Port > 0 && ls.CSRF != "" {
		ok := callLSGetAvailableModels(r.Context(), ls)
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "restarted": false, "resynced": ok, "lsPort": ls.Port})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"restarted": false,
		"resynced":  false,
		"message":   "Language Server handle is inside the IDE/App host process",
	})
}
