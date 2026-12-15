package gateway

import (
	"net/http"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func (d *DaemonServer) registerShareAndUpdaterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/share/", d.handleShareControl)
	mux.HandleFunc("/api/updater/", d.handleUpdaterControl)
}

func (d *DaemonServer) handleShareControl(w http.ResponseWriter, r *http.Request) {
	if d.shareSrv == nil {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": "share gateway disabled"})
		return
	}
	p := r.URL.Path
	switch {
	case strings.HasPrefix(p, "/api/share/history") && r.Method == http.MethodGet:
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "history": d.shareSrv.History(200)})
	case strings.HasPrefix(p, "/api/share/list") && r.Method == http.MethodGet:
		cid := r.URL.Query().Get("cascadeId")
		shares := d.shareSrv.ListShares(cid)
		snap := d.accountsLoad()
		safeAccs := make([]map[string]any, 0, len(snap.Accounts))
		for _, a := range snap.Accounts {
			tier := a.TierType
			if tier == "" {
				tier = a.Tier
			}
			safeAccs = append(safeAccs, map[string]any{"email": a.Email, "tier": tier, "is_primary": a.IsPrimary})
		}
		ifaces := sharegw.GetLanInterfaces()
		lanIps := make([]string, 0, len(ifaces))
		for _, it := range ifaces {
			lanIps = append(lanIps, it.IP)
		}
		limitedCount, fullCount := 0, 0
		for _, sh := range shares {
			if sh.Scope == "full" {
				fullCount++
			} else {
				limitedCount++
			}
		}
		srvView := d.shareSrv.GetServerConfigView()
		srvCount := 0
		if srvView.Enabled {
			srvCount = 1
		}
		ports := d.shareSrv.Ports()
		runningModes := d.shareSrv.RunningModes()
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok":            true,
			"shares":        shares,
			"history":       d.shareSrv.History(200),
			"counts":        map[string]int{"total": len(shares), "limited": limitedCount, "full": fullCount, "server": srvCount, "active": len(shares)},
			"lanIps":        lanIps,
			"lanInterfaces": ifaces,
			"serverDomain":  srvView.Domain,
			"activeTitle":   "",
			"port":          ports.Chat,
			"ports":         ports,
			"runningModes":  runningModes,
			"running":       runningModes["chat"] || runningModes["full"] || runningModes["server"],
			"lsConnected":   d.shareSrv.IsLSConnected(),
			"server":        srvView,
			"accounts":      safeAccs,
		})
	case strings.HasPrefix(p, "/api/share/create") && r.Method == http.MethodPost:
		var in sharegw.CreateShareInput
		if !decodeJSONStrict(w, r, 512<<10, &in, "invalid input") {
			return
		}
		entry, err := d.shareSrv.CreateShare(in)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "share": entry, "ports": d.shareSrv.Ports()})
	case strings.HasPrefix(p, "/api/share/update") && r.Method == http.MethodPost:
		var patch sharegw.UpdateShareInput
		if !decodeJSONStrict(w, r, 256<<10, &patch, "invalid share patch") {
			return
		}
		updated, err := d.shareSrv.UpdateShare(patch)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "share": updated, "shares": d.shareSrv.ListShares("")})
	case strings.HasPrefix(p, "/api/share/revoke") && r.Method == http.MethodPost:
		m, ok := decodeBodyMap(w, r)
		if !ok {
			return
		}
		revoked, err := d.shareSrv.RevokeShare(strField(m, "token"))
		if err != nil {
			writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		code := http.StatusOK
		if !revoked {
			code = http.StatusNotFound
		}
		writeJSONDaemon(w, code, map[string]any{"ok": revoked, "revoked": revoked})
	case strings.HasPrefix(p, "/api/share/server/config") && r.Method == http.MethodGet:
		shares := d.shareSrv.ListShares("")
		srvView := d.shareSrv.GetServerConfigView()
		srvCount := 0
		if srvView.Enabled {
			srvCount = 1
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok":     true,
			"server": srvView,
			"ports":  d.shareSrv.Ports(),
			"counts": map[string]int{"total": len(shares), "server": srvCount, "active": len(shares)},
		})
	case strings.HasPrefix(p, "/api/share/server/update") && r.Method == http.MethodPost:
		var patch sharegw.ServerUpdateInput
		if !decodeJSONStrict(w, r, 64<<10, &patch, "invalid config") {
			return
		}
		requireCur := strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Agy-Share-Scope")), "server")
		view, ports, err := d.shareSrv.UpdateServerConfigWithAuth(patch, requireCur)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "server": view, "config": view, "ports": ports})
	case strings.HasPrefix(p, "/api/share/server/revoke-sessions") && r.Method == http.MethodPost:
		m, ok := decodeBodyMap(w, r)
		if !ok {
			return
		}
		count, view := d.shareSrv.RevokeServerSessions(strField(m, "sessionKey"))
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "revoked": count, "revokedCount": count, "server": view})
	case strings.HasPrefix(p, "/api/share/ports") && r.Method == http.MethodPost:
		var body struct {
			Chat   int `json:"chat"`
			Full   int `json:"full"`
			Server int `json:"server"`
		}
		if !decodeJSONStrict(w, r, 16<<10, &body, "invalid port payload") {
			return
		}
		ports, err := d.shareSrv.UpdateModePorts(body.Chat, body.Full, body.Server)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "ports": ports, "server": d.shareSrv.GetServerConfigView()})
	case strings.HasPrefix(p, "/api/share/register-ls") && r.Method == http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		ls, err := sharegw.ParseRegisterLS(r.Body)
		if err != nil {
			if isMaxBytesError(err) {
				writeJSONDaemon(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "request body too large"})
				return
			}
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid LS registration"})
			return
		}
		d.shareSrv.RegisterLS(ls)
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "lsConnected": d.shareSrv.IsLSConnected()})
	default:
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": "unknown share endpoint"})
	}
}

func (d *DaemonServer) handleUpdaterControl(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimRight(r.URL.Path, "/")
	tgt := "app"
	if r.URL.Query().Get("target") == "ide" {
		tgt = "ide"
	}
	switch {
	case p == "/api/updater/check" && r.Method == http.MethodGet:
		force := r.URL.Query().Get("force") == "1" || r.URL.Query().Get("force") == "true"
		writeJSONDaemon(w, http.StatusOK, d.buildTargetUpdateCheck(r.Context(), tgt, force))
	case p == "/api/updater/status" && r.Method == http.MethodGet:
		writeJSONDaemon(w, http.StatusOK, readUpdaterStatusFile(tgt))
	case p == "/api/updater/apply" && r.Method == http.MethodPost:
		m, ok := decodeBodyMap(w, r)
		if !ok {
			return
		}
		target := "app"
		if strField(m, "target") == "ide" {
			target = "ide"
		}
		mode := "full"
		if strField(m, "mode") == "patches" {
			mode = "patches"
		}
		force, _ := boolField(m, "force")
		code, out := d.triggerTurboDetachedUpdate(target, mode, strField(m, "installDir"), strField(m, "version"), strField(m, "url"), force)
		writeJSONDaemon(w, code, out)
	default:
		res, _ := d.admin().CheckSelfUpdate(r.Context())
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "check": res, "version": version.Current()})
	}
}
