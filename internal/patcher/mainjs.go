package patcher

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/mainjspatch"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// ReplaceCostDollarIcon swaps the circular dollar SVG with bar-chart paths in IDE bundles.
func ReplaceCostDollarIcon(source string) (string, int) {
	return mainjspatch.ReplaceCostDollarIcon(source)
}

// RestoreCostDollarIcon reverts bar-chart paths back to original dollar circle SVG.
func RestoreCostDollarIcon(source string) (string, int) {
	return mainjspatch.RestoreCostDollarIcon(source)
}

// PatchSidebarChatLimit unlocks configurable sidebar recent chat count.
func PatchSidebarChatLimit(source string) (string, int) {
	return mainjspatch.PatchSidebarChatLimit(source)
}

// PatchContextTarget enables overriding maxTokenLimit via globalThis.__SUITE_CONTEXT_TARGET.
func PatchContextTarget(source string) (string, int) {
	return mainjspatch.PatchContextTarget(source)
}

// PatchDefaultNoProject defaults new standalone chats to "outside-of-project".
func PatchDefaultNoProject(source string) (string, int) {
	return mainjspatch.PatchDefaultNoProject(source)
}

// PatchNoGoogleSignIn bypasses blocking onboarding SIGN_OUT screens so Account Selector remains reachable.
func PatchNoGoogleSignIn(source string) (string, int) {
	return mainjspatch.PatchNoGoogleSignIn(source)
}

// PatchUserStatusDraftSafe prevents Immer from storing a revoked child proxy on userStatus[Symbol("PENDING_PLAN_CHANGE_NUX")].
func PatchUserStatusDraftSafe(source string) (string, int) {
	return mainjspatch.PatchUserStatusDraftSafe(source)
}

const (
	forkTarget      = `.get("conversationForking")?.enabled??!1`
	forkReplacement = `.get("conversationForking")?.enabled??/*FORK_EXP*/!0`
	forkLegacyBad   = `(/*FORK_EXP*/!0)`
)

// PatchIdeConversationForking enables conversationForking in IDE core files.
func PatchIdeConversationForking(ideDir string) {
	outDir := filepath.Join(paths.ResolveIDEAppDir(ideDir), "out")
	for _, rel := range []string{"main.js", filepath.Join("vs", "workbench", "workbench.desktop.main.js"), filepath.Join("jetskiAgent", "main.js")} {
		p := filepath.Join(outDir, rel)
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		code := string(raw)
		changed := false
		if strings.Contains(code, forkLegacyBad) {
			code = strings.ReplaceAll(code, forkLegacyBad, forkReplacement)
			changed = true
		}
		if strings.Contains(code, forkTarget) {
			code = strings.ReplaceAll(code, forkTarget, forkReplacement)
			changed = true
		}
		if changed {
			_ = os.WriteFile(p, []byte(code), 0o644)
		}
	}
}

// UnpatchIdeConversationForking reverts conversationForking in IDE core files.
func UnpatchIdeConversationForking(ideDir string) {
	outDir := filepath.Join(paths.ResolveIDEAppDir(ideDir), "out")
	for _, rel := range []string{"main.js", filepath.Join("vs", "workbench", "workbench.desktop.main.js"), filepath.Join("jetskiAgent", "main.js")} {
		p := filepath.Join(outDir, rel)
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		code := string(raw)
		changed := false
		if strings.Contains(code, forkReplacement) {
			code = strings.ReplaceAll(code, forkReplacement, forkTarget)
			changed = true
		}
		if strings.Contains(code, forkLegacyBad) {
			code = strings.ReplaceAll(code, forkLegacyBad, forkTarget)
			changed = true
		}
		if changed {
			_ = os.WriteFile(p, []byte(code), 0o644)
		}
	}
}
