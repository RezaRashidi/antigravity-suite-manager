package errlog

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestDirLogStatesBounded(t *testing.T) {
	base := t.TempDir()
	for i := 0; i < 40; i++ {
		dir := filepath.Join(base, fmt.Sprintf("dir-%02d", i))
		if _, err := Log(Record{Category: "test", Error: "boom"}, Options{Dir: dir}); err != nil {
			t.Fatalf("LogWithOptions(%d) failed: %v", i, err)
		}
	}
	writeMu.Lock()
	n := len(dirLogStates)
	writeMu.Unlock()
	if n > 32 {
		t.Fatalf("expected dirLogStates bounded to <= 32, got %d", n)
	}
}
