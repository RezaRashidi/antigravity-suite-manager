package errlog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
)

func TestCoalescingDedupAndFilteringRound3(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	ResetDedupForTest()

	dir := t.TempDir()
	t0 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)

	// Spam 6 identical security_block events within 15 seconds -> only 1 written immediately.
	first, err := Log(Record{
		Category:   "security_block",
		StatusCode: 403,
		Reason:     "forbidden_origin_or_token",
		Path:       "/api/turbo/state",
		Error:      "forbidden",
	}, Options{Dir: dir, Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 5; i++ {
		dup, err := Log(Record{
			Category:   "security_block",
			StatusCode: 403,
			Reason:     "forbidden_origin_or_token",
			Path:       "/api/turbo/state",
			Error:      "forbidden",
		}, Options{Dir: dir, Now: t0.Add(time.Duration(i*3) * time.Second)})
		if err != nil {
			t.Fatal(err)
		}
		if dup.ErrorID != first.ErrorID || dup.Repeated != i+1 {
			t.Fatalf("expected coalesced repeated=%d id=%s, got id=%s repeated=%d", i+1, first.ErrorID, dup.ErrorID, dup.Repeated)
		}
	}

	// Next event after 5m window resets burst and carries Repeated = 6.
	afterWin, err := Log(Record{
		Category:   "security_block",
		StatusCode: 403,
		Reason:     "forbidden_origin_or_token",
		Path:       "/api/turbo/state",
		Error:      "forbidden",
	}, Options{Dir: dir, Now: t0.Add(6 * time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if afterWin.Repeated != 6 {
		t.Fatalf("expected Repeated=6 on post-window record, got %+v", afterWin)
	}

	// Structured routing_decision + oauth_flow with zero leaked secrets.
	_, err = Log(Record{
		Category:         "routing_decision",
		Phase:            "routing",
		CorrID:           "CORR-TEST-42",
		CascadeID:        "cas-xyz",
		Model:            "claude-opus-4-6-thinking",
		RequestedAccount: "user1@example.com",
		ActualAccount:    "user2@example.com",
		Reason:           "tier_safe_skip_free ya29.secret-token-never-logged",
		Error:            "Authorization: Bearer GOCSPX-secret-value-never-logged",
	}, Options{Dir: dir, Now: t0.Add(7 * time.Minute)})
	if err != nil {
		t.Fatal(err)
	}

	rawBytes, err := os.ReadFile(filepath.Join(dir, ActiveFilename))
	if err != nil {
		t.Fatal(err)
	}
	raw := string(rawBytes)
	if strings.Contains(raw, "ya29.secret-token-never-logged") || strings.Contains(raw, "GOCSPX-secret-value-never-logged") {
		t.Fatalf("secrets leaked to errors.jsonl: %s", raw)
	}

	// Filter excluding security_block should hide spam and show routing_decision only.
	noSpam := ReadRecentFiltered(QueryOptions{
		Dir:               dir,
		ExcludeCategories: []string{"security_block"},
		Limit:             20,
	})
	if len(noSpam) != 1 || noSpam[0].CorrID != "CORR-TEST-42" || noSpam[0].CascadeID != "cas-xyz" {
		t.Fatalf("unexpected ExcludeCategories result: %+v", noSpam)
	}
	byCorr := ReadRecentFiltered(QueryOptions{Dir: dir, CorrID: "CORR-TEST-42", Limit: 10})
	if len(byCorr) != 1 || byCorr[0].Category != "routing_decision" {
		t.Fatalf("unexpected CorrID filter result: %+v", byCorr)
	}

	// Daemon target log tail via dlog.Init
	dlogPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := dlog.Init(dlog.Options{FilePath: dlogPath, Level: "info"}); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = dlog.Close() }()
	dlog.Infof("corr=CORR-TEST-42 sample daemon event")
	tails := ReadTailAppLogs("daemon", "CORR-TEST-42", 10)
	if len(tails) != 1 || !strings.Contains(tails[0], "CORR-TEST-42") {
		t.Fatalf("expected ReadTailAppLogs(daemon) match, got %+v", tails)
	}
}
