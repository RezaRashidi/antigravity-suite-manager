package accounts

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

func sqliteReadURI(dbPath, extraQuery string) string {
	if abs, err := filepath.Abs(dbPath); err == nil {
		dbPath = abs
	}
	slash := strings.ReplaceAll(filepath.ToSlash(dbPath), "\\", "/")
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := url.URL{Scheme: "file", Path: slash, RawQuery: extraQuery}
	return u.String()
}

// readSQLiteItemTableKeys reads selected keys from VS Code/Electron state.vscdb using modernc.org/sqlite.
func readSQLiteItemTableKeys(dbPath string, wanted []string) (map[string]string, error) {
	if len(wanted) == 0 {
		return map[string]string{}, nil
	}
	if _, err := os.Stat(dbPath); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// Try read-only WAL-aware access first, then fall back to immutable if Electron holds locks.
	queries := []string{
		"mode=ro&_pragma=busy_timeout(200)&_pragma=query_only(1)",
		"mode=ro&immutable=1&_pragma=query_only(1)",
	}
	var lastErr error
	for _, q := range queries {
		out, err := queryItemTableKeys(ctx, sqliteReadURI(dbPath, q), wanted)
		if err == nil {
			return out, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func queryItemTableKeys(ctx context.Context, dsn string, wanted []string) (map[string]string, error) {
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	placeholders := strings.Repeat("?,", len(wanted)-1) + "?"
	args := make([]any, len(wanted))
	for i, k := range wanted {
		args[i] = k
	}
	rows, err := db.QueryContext(ctx, fmt.Sprintf("SELECT key, CAST(value AS TEXT) FROM ItemTable WHERE key IN (%s)", placeholders), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]string, len(wanted))
	for rows.Next() {
		var k, v sql.NullString
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if k.Valid && v.Valid {
			out[k.String] = v.String
		}
	}
	return out, rows.Err()
}
