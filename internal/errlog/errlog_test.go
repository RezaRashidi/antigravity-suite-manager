package errlog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestConstantsAndSevenDay200MBRotation(t *testing.T) {
	if RetentionDays != 7 {
		t.Fatalf("expected RetentionDays=7, got %d", RetentionDays)
	}
	if MaxSingleFileBytes != 200*1024*1024 {
		t.Fatalf("expected MaxSingleFileBytes=200MB, got %d", MaxSingleFileBytes)
	}

	dir := t.TempDir()
	day0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.Local)
	day6 := time.Date(2026, 12, 7, 10, 0, 0, 0, time.Local)
	day7 := time.Date(2026, 12, 8, 10, 0, 0, 0, time.Local)

	rec, err := Log(Record{
		Source:     "go_daemon",
		Category:   "security_block",
		StatusCode: 403,
		Model:      "test-model",
		Proxy:      "http://u:mysecretpw@127.0.0.1:8080",
		Error:      "Authorization: Bearer ya29.supersecret999 failed",
	}, Options{Dir: dir, Now: day0})
	if err != nil {
		t.Fatalf("Log failed: %v", err)
	}
	if !strings.HasPrefix(rec.ErrorID, "ERR-20261201-") {
		t.Fatalf("unexpected ErrorID: %q", rec.ErrorID)
	}
	if strings.Contains(rec.Proxy, "mysecretpw") || strings.Contains(rec.Error, "ya29.supersecret999") {
		t.Fatalf("expected credentials redacted, got proxy=%q err=%q", rec.Proxy, rec.Error)
	}

	activePath := filepath.Join(dir, ActiveFilename)
	_ = os.Chtimes(activePath, day0, day0)

	// Day 6 write rolls day0 to errors-2026-12-01.jsonl and preserves it (within 7 days).
	if _, err := Log(Record{Error: "day6"}, Options{Dir: dir, Now: day6}); err != nil {
		t.Fatal(err)
	}
	arc0 := filepath.Join(dir, "errors-2026-12-01.jsonl")
	if _, err := os.Stat(arc0); err != nil {
		t.Fatalf("expected 6-day-old archive preserved under 7-day retention: %v", err)
	}
	_ = os.Chtimes(arc0, day0, day0)
	_ = os.Chtimes(activePath, day6, day6)

	// Day 7 rolls day6 and purges day0 (>= 7 days old).
	if _, err := Log(Record{Error: "day7"}, Options{Dir: dir, Now: day7}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(arc0); !os.IsNotExist(err) {
		t.Fatalf("expected 7-day-old errors-2026-12-01.jsonl purged")
	}
	if _, err := os.Stat(filepath.Join(dir, "errors-2026-12-07.jsonl")); err != nil {
		t.Fatalf("expected 1-day-old errors-2026-12-07.jsonl kept: %v", err)
	}

	// Verify intra-day size overflow rolls active file to .1.jsonl
	_ = os.WriteFile(activePath, []byte("oversize-entry\n"), 0o600)
	_ = os.Chtimes(activePath, day7, day7)
	if _, err := Log(Record{Error: "after-size-rot"}, Options{Dir: dir, Now: day7, MaxSingleFileBytes: 5}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "errors-2026-12-08.jsonl")); err != nil {
		t.Fatalf("expected size-based rotation file: %v", err)
	}

	// Verify ReadTailAppLogs seeks and redacts App/IDE language_server.log & main.log cleanly
	home := t.TempDir()
	t.Setenv("REAL_HOME", home)
	appLogs := filepath.Join(home, ".config", "Antigravity", "logs")
	ideLogs := filepath.Join(home, ".config", "Antigravity IDE", "logs")
	_ = os.MkdirAll(appLogs, 0o755)
	_ = os.MkdirAll(ideLogs, 0o755)
	bigPad := strings.Repeat("INFO noise line\n", 18000)
	_ = os.WriteFile(filepath.Join(appLogs, "language_server.log"), []byte(bigPad+"ERROR Authorization: Bearer secret_ls_tok_123456\n"), 0o644)
	_ = os.WriteFile(filepath.Join(ideLogs, "main.log"), []byte("ERROR key=AIzaSySecret1234567890123\n"), 0o644)

	appOut := ReadTailAppLogs("app", "ERROR", 10)
	if len(appOut) != 1 || strings.Contains(appOut[0], "secret_ls_tok_123456") || !strings.Contains(appOut[0], "[REDACTED]") {
		t.Fatalf("unexpected redacted ReadTailAppLogs(app): %+v", appOut)
	}
	allOut := ReadTailAppLogs("", "ERROR", 10)
	if len(allOut) != 2 || strings.Contains(strings.Join(allOut, "\n"), "AIzaSySecret1234567890123") {
		t.Fatalf("unexpected ReadTailAppLogs(all): %+v", allOut)
	}
}

func TestReadRecentFiltersAndSorting(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	cfg := filepath.Join(t.TempDir(), "cfg")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfg)

	rec1, err := Log(Record{Category: "http_error", Model: "gemini-2.5-pro", Account: "user1@example.com", Error: "429 quota hit"}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	rec2, err := Log(Record{Category: "security_block", Model: "gpt-5.1", Account: "user2@example.com", Error: "forbidden origin"}, Options{Now: time.Now().Add(time.Second)})
	if err != nil {
		t.Fatal(err)
	}
	all := ReadRecent("", "", "", "", 10)
	if len(all) != 2 || all[0].ErrorID != rec2.ErrorID {
		t.Fatalf("expected newest record first (%s), got %+v", rec2.ErrorID, all)
	}
	byID := ReadRecent(rec1.ErrorID, "", "", "", 10)
	if len(byID) != 1 || byID[0].ErrorID != rec1.ErrorID {
		t.Fatalf("expected errorId filter match %s, got %+v", rec1.ErrorID, byID)
	}
	byMod := ReadRecent("", "forbidden", "gpt-5.1", "security_block", 1)
	if len(byMod) != 1 || byMod[0].ErrorID != rec2.ErrorID {
		t.Fatalf("expected combined filter match, got %+v", byMod)
	}

	// Reason redaction + valid UTF-8 truncation of BodySnippet
	utfBody := strings.Repeat("a", 1498) + "🔥extra"
	rec3, err := Log(Record{
		Category:    "reason_test",
		Reason:      "x-api-key: sk-secret-reason-123456",
		BodySnippet: utfBody,
		Error:       "err",
	}, Options{Now: time.Now().Add(2 * time.Second)})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rec3.Reason, "sk-secret-reason-123456") {
		t.Fatalf("expected Reason redacted, got %q", rec3.Reason)
	}
	if !utf8.ValidString(rec3.BodySnippet) || len(rec3.BodySnippet) > 1500 {
		t.Fatalf("expected valid UTF-8 <=1500 bytes, got len=%d valid=%v", len(rec3.BodySnippet), utf8.ValidString(rec3.BodySnippet))
	}

	// Filter must apply before limit truncation even with many newer non-matching entries
	for i := 0; i < 15; i++ {
		if _, err := Log(Record{Category: "noise", Error: "noise"}, Options{Now: time.Now().Add(time.Duration(10+i) * time.Second)}); err != nil {
			t.Fatal(err)
		}
	}
	found := ReadRecent("", "", "", "reason_test", 1)
	if len(found) != 1 || found[0].ErrorID != rec3.ErrorID {
		t.Fatalf("expected filtered record found behind newer noise, got %+v", found)
	}
}
