package main

import (
	"testing"

	"github.com/spf13/cobra"
)

func TestBuildRootCmdDisablesWindowsExplorerMousetrap(t *testing.T) {
	_ = buildRootCmd()
	if cobra.MousetrapHelpText != "" {
		t.Fatalf("expected cobra.MousetrapHelpText to be disabled (empty) for Explorer GUI launches, got %q", cobra.MousetrapHelpText)
	}
}
