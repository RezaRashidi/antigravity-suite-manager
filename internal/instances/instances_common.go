// Package instances manages isolated and shared Linux Antigravity App/IDE profile instances.
package instances

import (
	"fmt"
	"hash/crc32"
	"regexp"
	"strconv"
	"strings"
)

var validInstanceIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,32}$`)

// Instance describes a configured Antigravity App or IDE profile instance on disk.
type Instance struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Kind         string `json:"kind"`
	ProfileDir   string `json:"profileDir"`
	LauncherPath string `json:"launcherPath"`
	DesktopPath  string `json:"desktopPath"`
	EngineDir    string `json:"engineDir,omitempty"`
	HistoryMode  string `json:"historyMode"`
	SkillsMode   string `json:"skillsMode"`
	AccountsMode string `json:"accountsMode"`
	RouterPort   int    `json:"routerPort"`
	IsPrimary    bool   `json:"isPrimary,omitempty"`
}

// CreateOptions configures creating a new Antigravity App or IDE profile instance.
type CreateOptions struct {
	Kind         string
	Name         string
	HistoryMode  string
	SkillsMode   string
	AccountsMode string
	AppDir       string
	IDEDir       string
}

type cloneMetadata struct {
	Type         string `json:"type"`
	ID           string `json:"id"`
	HistoryMode  string `json:"history_mode"`
	SkillsMode   string `json:"skills_mode"`
	AccountsMode string `json:"accounts_mode"`
	RouterPort   int    `json:"router_port"`
}

// ValidateID enforces strict instance identifier syntax (^[a-zA-Z0-9_-]{1,32}$) and rejects reserved primary IDs.
func ValidateID(id string) error {
	clean := strings.TrimSpace(id)
	if !validInstanceIDRe.MatchString(clean) {
		return fmt.Errorf("invalid instance id %q: must match ^[a-zA-Z0-9_-]{1,32}$", id)
	}
	low := strings.ToLower(clean)
	if low == "1" || low == "primary" || low == "default" {
		return fmt.Errorf("instance id %q is reserved for the primary installation", id)
	}
	return nil
}

func normalizeKind(kind string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "app":
		return "app", nil
	case "ide":
		return "ide", nil
	default:
		return "", fmt.Errorf("invalid instance kind %q (expected app or ide)", kind)
	}
}

func normalizeMode(mode string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", "shared":
		return "shared", nil
	case "isolated", "private":
		return "isolated", nil
	default:
		return "", fmt.Errorf("invalid mode %q (expected shared or isolated)", mode)
	}
}

func computeCloneRouterPort(kind, id string) int {
	if n, err := strconv.Atoi(id); err == nil && n >= 0 {
		base := 42000
		if kind == "ide" {
			base = 42100
		}
		off := n % 99
		if off == 0 {
			off = 99
		}
		return base + off
	}
	sum := crc32.ChecksumIEEE([]byte(kind + ":" + id))
	return 42200 + int(sum%700)
}
