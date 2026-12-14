package gateway

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func isMaxBytesError(err error) bool {
	var maxErr *http.MaxBytesError
	return errors.As(err, &maxErr)
}

func decodeJSONStrict(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any, invalidMsg string) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		if isMaxBytesError(err) {
			writeJSONDaemon(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "request body too large"})
			return false
		}
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": invalidMsg})
		return false
	}
	return true
}

func decodeBodyMap(w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		if isMaxBytesError(err) {
			writeJSONDaemon(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "request body too large"})
			return nil, false
		}
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "failed to read request body"})
		return nil, false
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return map[string]any{}, true
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid JSON body"})
		return nil, false
	}
	return m, true
}

func strField(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return strings.TrimSpace(v)
}

func boolField(m map[string]any, k string) (bool, bool) {
	v, ok := m[k].(bool)
	return v, ok
}
