package gateway

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func (d *DaemonServer) registerUsageAndExpRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/experiments", d.handleExperiments)
	mux.HandleFunc("/api/usage/pricing", d.handleUsagePricing)
	mux.HandleFunc("/api/usage/active", d.handleUsageActive)
	mux.HandleFunc("/api/usage/dashboard", d.handleUsageDashboard)
	mux.HandleFunc("/api/usage/summary", d.handleUsageDashboard)
	mux.HandleFunc("/api/usage/audit", d.handleUsageAudit)
	mux.HandleFunc("/api/usage/search", d.handleUsageSearch)
	mux.HandleFunc("/api/usage/abort-stream", d.handleUsageAbortStream)
}

func (d *DaemonServer) handleExperiments(w http.ResponseWriter, r *http.Request) {
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	if r.Method == http.MethodGet {
		writeJSONDaemon(w, http.StatusOK, readExperimentsConfigMap())
		return
	}
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cur := readExperimentsConfigMap()
	curFlags, _ := cur["flags"].(map[string]any)
	if curFlags == nil {
		curFlags = map[string]any{}
	}
	curCfg, _ := cur["config"].(map[string]any)
	if curCfg == nil {
		curCfg = map[string]any{}
	}
	if fMap, ok := m["flags"].(map[string]any); ok {
		for k, v := range fMap {
			if b, ok := v.(bool); ok {
				curFlags[k] = b
			}
		}
	}
	if cMap, ok := m["config"].(map[string]any); ok {
		for k, v := range cMap {
			curCfg[k] = v
		}
	}
	saved := map[string]any{"flags": curFlags, "config": curCfg}
	raw, _ := json.MarshalIndent(saved, "", "  ")
	if err := safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	invalidateExperimentsConfigCache()
	usage.InvalidatePricingCache()
	out := readExperimentsConfigMap()
	out["ok"] = true
	writeJSONDaemon(w, http.StatusOK, out)
}

func (d *DaemonServer) handleUsagePricing(w http.ResponseWriter, _ *http.Request) {
	models, table := usage.ExportRates()
	fb := usage.LoadPricingFallbackConfig()
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":        true,
		"source":    "embedded",
		"fetchedAt": time.Now().UnixMilli(),
		"table":     table,
		"models":    models,
		"fallback":  fb,
	})
}

func (d *DaemonServer) handleUsageActive(w http.ResponseWriter, r *http.Request) {
	if d.usageStore == nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "turns": 0, "costUsd": 0.0})
		return
	}
	cid := r.URL.Query().Get("cascadeId")
	writeJSONDaemon(w, http.StatusOK, d.usageStore.ActiveCascade(cid))
}

func (d *DaemonServer) handleUsageDashboard(w http.ResponseWriter, r *http.Request) {
	if d.usageStore == nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "totals": map[string]any{}, "turns": []any{}})
		return
	}
	q := r.URL.Query()
	rng := q.Get("range")
	if rng == "" {
		rng = "7d"
	}
	acc := q.Get("account")
	if acc == "" {
		acc = "all"
	}
	writeJSONDaemon(w, http.StatusOK, d.usageStore.Dashboard(rng, acc, q.Get("from"), q.Get("to")))
}

func (d *DaemonServer) handleUsageAudit(w http.ResponseWriter, r *http.Request) {
	if d.usageStore == nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "sessions": []any{}, "turns": []any{}})
		return
	}
	cid := r.URL.Query().Get("cascadeId")
	if cid != "" {
		writeJSONDaemon(w, http.StatusOK, d.usageStore.AuditSessionDetail(cid))
		return
	}
	q := r.URL.Query().Get("q")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 {
		limit = 25
	}
	sessions := d.usageStore.Audit(q, limit)
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "sessions": sessions})
}

func (d *DaemonServer) handleUsageSearch(w http.ResponseWriter, r *http.Request) {
	if d.usageStore == nil {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "results": []any{}})
		return
	}
	q := r.URL.Query().Get("q")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 50 {
		limit = 25
	}
	results := d.usageStore.SearchTranscripts(q, limit)
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "query": q, "results": results})
}

func (d *DaemonServer) handleUsageAbortStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "POST required"})
		return
	}
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cid := strField(m, "cascadeId")
	aborted := d.abortStreams(cid)
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "aborted": aborted, "cascadeId": cid})
}
