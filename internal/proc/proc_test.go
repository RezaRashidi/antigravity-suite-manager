package proc

import (
	"os"
	"testing"
	"time"
)

func TestExistsWaitExitAndRelaunchValidation(t *testing.T) {
	if Exists(0) || Exists(-5) {
		t.Fatalf("non-positive PIDs must not report as existing")
	}
	if !WaitExit(0, 10*time.Millisecond) {
		t.Fatalf("WaitExit(0) must return true immediately")
	}
	pid := int32(os.Getpid())
	if !Exists(pid) {
		t.Fatalf("expected current PID %d to exist", pid)
	}

	if err := Relaunch(0, "", nil); err == nil {
		t.Fatalf("Relaunch with empty path must fail rather than executing '.'")
	}
	if err := Relaunch(0, "   ", nil); err == nil {
		t.Fatalf("Relaunch with whitespace path must fail")
	}
	if err := Relaunch(0, "/nonexistent-antigravity-binary-test-12345", nil); err == nil {
		t.Fatalf("Relaunch with missing binary must fail")
	}
	// Ensure helper never panics even across invalid target
	_ = IsAntigravityRunning("unknown")
	if WaitExit(pid, 10*time.Millisecond) {
		t.Fatalf("expected WaitExit on live self PID to return false on short timeout")
	}
}
