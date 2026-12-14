package gateway

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func (d *DaemonServer) registerTurboModelRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/turbo/custom-models", d.handleCustomModelsRoot)
	mux.HandleFunc("/api/turbo/custom-models/discover", d.handleCustomModelsDiscover)
	mux.HandleFunc("/api/turbo/custom-models/endpoint", d.handleCustomEndpointSave)
	mux.HandleFunc("/api/turbo/custom-models/endpoint/models", d.handleCustomEndpointModels)
	mux.HandleFunc("/api/turbo/custom-models/endpoint/delete", d.handleCustomEndpointDelete)
	mux.HandleFunc("/api/turbo/custom-models/delete", d.handleCustomModelDelete)
	mux.HandleFunc("/api/turbo/custom-models/test", d.handleCustomModelTest)
}

func (d *DaemonServer) listCustomEndpoints() []accounts.Account {
	snap := d.accountsLoad()
	var eps []accounts.Account
	for _, a := range snap.Accounts {
		if a.Provider == "custom_endpoint" {
			eps = append(eps, a)
		}
	}
	if eps == nil {
		eps = []accounts.Account{}
	}
	return eps
}

func readCustomModelsJSONList() []map[string]any {
	fp := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "custom_models.json")
	raw, err := os.ReadFile(fp)
	if err != nil {
		return []map[string]any{}
	}
	var root struct {
		Models []map[string]any `json:"models"`
	}
	if json.Unmarshal(raw, &root) != nil || root.Models == nil {
		return []map[string]any{}
	}
	return root.Models
}

func writeCustomModelsJSONList(models []map[string]any) error {
	fp := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "custom_models.json")
	raw, err := json.MarshalIndent(map[string]any{"models": models}, "", "  ")
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600)
}

func (d *DaemonServer) handleCustomModelsRoot(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		pol := accounts.ReadRouterPolicy()
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok":              true,
			"endpoints":       d.listCustomEndpoints(),
			"models":          readCustomModelsJSONList(),
			"presets":         accounts.DefaultCustomPresets(),
			"policy":          pol,
			"patches_enabled": cachedInstalledPatches(),
		})
		return
	}
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	if polObj, hasPol := m["policy"].(map[string]any); hasPol {
		pol := accounts.ReadRouterPolicy()
		rawPol, _ := json.Marshal(polObj)
		_ = json.Unmarshal(rawPol, &pol)
		_ = accounts.WriteRouterPolicy(pol)
		accounts.InvalidateCache()
	}
	modelObj, _ := m["model"].(map[string]any)
	if modelObj == nil && strField(m, "name") != "" && strField(m, "provider") != "" {
		modelObj = m
	}
	if modelObj != nil {
		name, _ := modelObj["name"].(string)
		name = strings.TrimSpace(name)
		if name == "" {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "model name required"})
			return
		}
		cur := readCustomModelsJSONList()
		replaced := false
		for i, item := range cur {
			if s, _ := item["name"].(string); s == name {
				cur[i] = modelObj
				replaced = true
				break
			}
		}
		if !replaced {
			cur = append(cur, modelObj)
		}
		if err := writeCustomModelsJSONList(cur); err != nil {
			writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "saved": modelObj, "models": cur, "endpoints": d.listCustomEndpoints()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"models":    readCustomModelsJSONList(),
		"endpoints": d.listCustomEndpoints(),
		"policy":    accounts.ReadRouterPolicy(),
	})
}

func (d *DaemonServer) handleCustomModelDelete(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	name := strField(m, "name")
	if name == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Model name required"})
		return
	}
	cur := readCustomModelsJSONList()
	next := make([]map[string]any, 0, len(cur))
	for _, item := range cur {
		if s, _ := item["name"].(string); s != name {
			next = append(next, item)
		}
	}
	if err := writeCustomModelsJSONList(next); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "models": next, "endpoints": d.listCustomEndpoints()})
}

func comparableEndpointURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + strings.TrimRight(u.Path, "/")
}

func (d *DaemonServer) handleCustomModelsDiscover(w http.ResponseWriter, r *http.Request) {
	var in accounts.CustomEndpointInput
	if !decodeJSONStrict(w, r, 1<<20, &in, "invalid discovery payload") {
		return
	}
	callerURL := strings.TrimSpace(in.APIURL)
	if strings.EqualFold(strings.TrimSpace(in.APIKey), "none") {
		in.APIKey = ""
	} else if in.ID != "" {
		store := accounts.GetCachedStore()
		if rec, ok := store.ByID[strings.ToLower(strings.TrimSpace(in.ID))]; ok {
			if callerURL == "" || comparableEndpointURL(callerURL) == comparableEndpointURL(rec.BaseURL) {
				if in.APIKey == "" {
					in.APIKey = rec.APIKey.Raw()
				}
				if in.APIURL == "" {
					in.APIURL = rec.BaseURL
				}
				if in.APIFormat == "" {
					in.APIFormat = rec.APIFormat
				}
			}
		}
	}
	if strings.TrimSpace(in.APIURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), in.APIURL); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Forbidden discovery URL: " + err.Error()})
			return
		}
	}
	models, err := accounts.DiscoverEndpointModels(r.Context(), in)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "success": true, "models": models})
}

func (d *DaemonServer) handleCustomEndpointSave(w http.ResponseWriter, r *http.Request) {
	var in accounts.CustomEndpointInput
	if !decodeJSONStrict(w, r, 2<<20, &in, "invalid endpoint JSON") {
		return
	}
	if err := netprobe.ValidateCustomEndpointURL(r.Context(), in.APIURL); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Invalid endpoint URL: " + err.Error()})
		return
	}
	acc, err := accounts.SaveCustomEndpoint(r.Context(), in)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"endpoint":  acc,
		"endpoints": d.listCustomEndpoints(),
		"models":    readCustomModelsJSONList(),
	})
}

func (d *DaemonServer) handleCustomEndpointModels(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	id := strings.ToLower(strField(m, "id"))
	if id == "" {
		id = strings.ToLower(strField(m, "email"))
	}
	if id == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Custom endpoint id required"})
		return
	}
	if modID := strField(m, "toggleModelId"); modID != "" {
		en, hasEn := boolField(m, "enabled")
		if !hasEn {
			en = true
		}
		if err := accounts.ToggleCustomEndpointModel(id, modID, en); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	if rawList, ok := m["discoveredModels"]; ok {
		b, _ := json.Marshal(rawList)
		var list []accounts.DiscoveredModel
		if json.Unmarshal(b, &list) == nil {
			if err := accounts.SaveCustomEndpointModels(id, list); err != nil {
				writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
	}
	if modCtxID := strField(m, "modelContextId"); modCtxID != "" {
		cw := 0
		if f, hasCw := m["contextWindow"].(float64); hasCw && f > 0 {
			cw = int(f)
			if cw < 8192 {
				cw = 8192
			} else if cw > 2000000 {
				cw = 2000000
			}
		}
		if err := accounts.UpdateAccountFieldOnDisk(id, func(doc map[string]any) bool {
			mcw, _ := doc["model_context_windows"].(map[string]any)
			if mcw == nil {
				mcw = map[string]any{}
			}
			if cw > 0 {
				mcw[modCtxID] = cw
			} else {
				delete(mcw, modCtxID)
			}
			if len(mcw) == 0 {
				delete(doc, "model_context_windows")
			} else {
				doc["model_context_windows"] = mcw
			}
			if disc, ok := doc["discovered_models"].([]any); ok {
				for _, item := range disc {
					dm, okM := item.(map[string]any)
					if !okM {
						continue
					}
					if mid, _ := dm["id"].(string); strings.EqualFold(strings.TrimSpace(mid), modCtxID) {
						if cw > 0 {
							dm["contextWindow"] = cw
						} else {
							delete(dm, "contextWindow")
						}
					}
				}
			}
			return true
		}); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	} else if cw, hasCw := m["contextWindow"].(float64); hasCw && cw > 0 {
		cwInt := int(cw)
		if err := accounts.UpdateAccountFieldOnDisk(id, func(doc map[string]any) bool {
			doc["context_window"] = cwInt
			return true
		}); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	accounts.InvalidateCache()
	snap := d.accountsLoad()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"endpoint":  findAccountInSnapshot(snap, id),
		"endpoints": d.listCustomEndpoints(),
		"models":    readCustomModelsJSONList(),
	})
}

func (d *DaemonServer) handleCustomEndpointDelete(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	id := strField(m, "id")
	if id == "" {
		id = strField(m, "email")
	}
	if err := accounts.DeleteCustomEndpoint(id); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"endpoints": d.listCustomEndpoints(),
		"models":    readCustomModelsJSONList(),
	})
}

func (d *DaemonServer) handleCustomModelTest(w http.ResponseWriter, r *http.Request) {
	var in accounts.CustomEndpointInput
	if !decodeJSONStrict(w, r, 1<<20, &in, "invalid test payload") {
		return
	}
	callerURL := strings.TrimSpace(in.APIURL)
	if strings.EqualFold(strings.TrimSpace(in.APIKey), "none") {
		in.APIKey = ""
	} else if in.ID != "" {
		store := accounts.GetCachedStore()
		if rec, ok := store.ByID[strings.ToLower(strings.TrimSpace(in.ID))]; ok {
			if callerURL == "" || comparableEndpointURL(callerURL) == comparableEndpointURL(rec.BaseURL) {
				if in.APIKey == "" {
					in.APIKey = rec.APIKey.Raw()
				}
				if in.APIURL == "" {
					in.APIURL = rec.BaseURL
				}
				if in.APIFormat == "" {
					in.APIFormat = rec.APIFormat
				}
			}
		}
	}
	if strings.TrimSpace(in.APIURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(r.Context(), in.APIURL); err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Forbidden test URL: " + err.Error()})
			return
		}
	}
	t0 := time.Now()
	models, err := accounts.DiscoverEndpointModels(r.Context(), in)
	ms := time.Since(t0).Milliseconds()
	if err != nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": false, "success": false, "error": err.Error(), "ms": ms})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "success": true, "modelCount": len(models), "ms": ms})
}
