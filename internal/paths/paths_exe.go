package paths

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// CleanExecutablePath normalizes an executable path by stripping Linux " (deleted)" markers.
func CleanExecutablePath(p string) string {
	p = strings.TrimSpace(p)
	for strings.HasSuffix(p, " (deleted)") {
		p = strings.TrimSuffix(p, " (deleted)")
	}
	return p
}

// DefaultDaemonExecutablePath returns the OS standard install path for the headless antigravity-daemon binary.
func DefaultDaemonExecutablePath() string {
	name := "antigravity-daemon"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	if cur := DefaultTurboExecutablePath(); cur != "" {
		return filepath.Join(filepath.Dir(cur), name)
	}
	return filepath.Join(ConfigDir(), "bin", name)
}

func isGoTestBinary(p string) bool {
	b := strings.ToLower(filepath.Base(strings.TrimSpace(p)))
	return strings.HasSuffix(b, ".test") || strings.HasSuffix(b, ".test.exe")
}

func resolveNamedExecutable(envVar, binName string, preferSelf bool) string {
	if envPath := strings.TrimSpace(os.Getenv(envVar)); envPath != "" {
		if st, err := os.Stat(envPath); err == nil && !st.IsDir() {
			return envPath
		}
	}
	selfPath := ""
	if exe, err := os.Executable(); err == nil && exe != "" {
		selfPath = CleanExecutablePath(exe)
		if resolved, rErr := filepath.EvalSymlinks(selfPath); rErr == nil && resolved != "" {
			selfPath = CleanExecutablePath(resolved)
		}
	}
	if selfPath != "" {
		sibling := filepath.Join(filepath.Dir(selfPath), binName)
		if st, err := os.Stat(sibling); err == nil && !st.IsDir() {
			return sibling
		}
		if preferSelf && !isGoTestBinary(selfPath) {
			if st, err := os.Stat(selfPath); err == nil && !st.IsDir() && strings.Contains(strings.ToLower(filepath.Base(selfPath)), "turbo") {
				return selfPath
			}
		}
	}
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		for _, dir := range []string{
			filepath.Join(HomeDir(), ".local", "bin"),
			filepath.Join(ConfigDir(), "bin"),
		} {
			if dir == "" {
				continue
			}
			cand := filepath.Join(dir, binName)
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				return cand
			}
		}
	}
	if preferSelf && selfPath != "" && !isGoTestBinary(selfPath) {
		if st, err := os.Stat(selfPath); err == nil && !st.IsDir() {
			return selfPath
		}
	}
	return ""
}

// ResolveTurboExecutablePath resolves the on-disk antigravity-turbo GUI/CLI binary path.
func ResolveTurboExecutablePath() string {
	name := "antigravity-turbo"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return resolveNamedExecutable("ANTIGRAVITY_TURBO_BIN", name, true)
}

// ResolveDaemonExecutablePath resolves the on-disk headless antigravity-daemon binary path.
func ResolveDaemonExecutablePath() string {
	name := "antigravity-daemon"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return resolveNamedExecutable("ANTIGRAVITY_DAEMON_BIN", name, false)
}
