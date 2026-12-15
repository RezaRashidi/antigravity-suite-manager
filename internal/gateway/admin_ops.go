package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// ReleaseSummary mirrors installer.Release JSON fields needed by gateway update checks.
type ReleaseSummary struct {
	Target      string `json:"target"`
	Version     string `json:"version"`
	ExecutionID string `json:"executionId,omitempty"`
	URL         string `json:"url"`
	Filename    string `json:"filename"`
	Cached      bool   `json:"cached"`
	CachePath   string `json:"cachePath,omitempty"`
}

// AdminOps decouples rare GUI/CLI/patcher/updater/backup/font management actions
// from the lightweight headless daemon so antigravity-daemon never links Gio, patcher,
// go-github, or heavy asset bundles in memory.
type AdminOps interface {
	TurboExecutable() string
	BuildMultiAccountBundleJS() ([]byte, error)
	ListFonts() (any, error)
	BackupCategories() (any, error)
	BackupsList() (any, error)
	BackupCreate(category, label string) (any, error)
	BackupRestore(rawFile string) (int, error)
	BackupCleanCache() (int, error)
	BackupCleanData(scope string) (int, error)
	PatchSingle(target, patchID, action string, purgeData bool) (map[string]any, error)
	PatchBulk(target string, only []string, force bool) (map[string]any, error)
	UnpatchBulk(target string, only []string, purgeData bool) error
	FetchReleases(ctx context.Context, target string) ([]ReleaseSummary, error)
	CheckSelfUpdate(ctx context.Context) (any, error)
	ApplySelfUpdate(ctx context.Context) (any, error)
}

type cliAdminOps struct {
	mu          sync.Mutex
	cachedBunJS []byte
}

func (c *cliAdminOps) TurboExecutable() string {
	return paths.ResolveTurboExecutablePath()
}

func (c *cliAdminOps) runJSONRPC(ctx context.Context, op string, reqPayload any, out any) error {
	exe := paths.ResolveTurboExecutablePath()
	lowBase := strings.ToLower(filepath.Base(exe))
	if exe == "" || strings.HasSuffix(lowBase, ".test") || strings.HasSuffix(lowBase, ".test.exe") {
		return fmt.Errorf("antigravity-turbo binary not installed")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var cancel context.CancelFunc
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		ctx, cancel = context.WithTimeout(ctx, 90*time.Second)
		defer cancel()
	}
	inBytes := []byte("{}")
	if reqPayload != nil {
		b, err := json.Marshal(reqPayload)
		if err != nil {
			return err
		}
		inBytes = b
	}
	cmd := exec.CommandContext(ctx, exe, "admin-rpc", "--op", op)
	cmd.Stdin = bytes.NewReader(inBytes)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := bytes.TrimSpace(stderr.Bytes())
		if len(msg) > 0 {
			return fmt.Errorf("%s", string(msg))
		}
		return err
	}
	if out != nil {
		if ptr, ok := out.(*[]byte); ok {
			*ptr = append([]byte(nil), stdout.Bytes()...)
			return nil
		}
		if err := json.Unmarshal(stdout.Bytes(), out); err != nil {
			return err
		}
	}
	return nil
}

func (c *cliAdminOps) BuildMultiAccountBundleJS() ([]byte, error) {
	c.mu.Lock()
	if len(c.cachedBunJS) > 0 {
		cp := append([]byte(nil), c.cachedBunJS...)
		c.mu.Unlock()
		return cp, nil
	}
	c.mu.Unlock()

	var raw []byte
	if err := c.runJSONRPC(context.Background(), "bundle-js", nil, &raw); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.cachedBunJS = append([]byte(nil), raw...)
	c.mu.Unlock()
	return raw, nil
}

func (c *cliAdminOps) ListFonts() (any, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return map[string]any{"all": []string{}, "fa": []string{}, "en": []string{}, "code": []string{}}, nil
	}
	var out any
	if err := c.runJSONRPC(context.Background(), "list-fonts", nil, &out); err != nil {
		return map[string]any{"all": []string{}, "fa": []string{}, "en": []string{}, "code": []string{}}, nil
	}
	return out, nil
}

func (c *cliAdminOps) BackupCategories() (any, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return []any{}, nil
	}
	var out any
	if err := c.runJSONRPC(context.Background(), "backup-categories", nil, &out); err != nil {
		return []any{}, nil
	}
	return out, nil
}

func (c *cliAdminOps) BackupsList() (any, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return map[string]any{"backups": []any{}, "categories": []any{}}, nil
	}
	var out any
	if err := c.runJSONRPC(context.Background(), "backups-list", nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *cliAdminOps) BackupCreate(category, label string) (any, error) {
	var out any
	err := c.runJSONRPC(context.Background(), "backups-create", map[string]any{"category": category, "label": label}, &out)
	return out, err
}

func (c *cliAdminOps) BackupRestore(rawFile string) (int, error) {
	var resp struct {
		Restored int `json:"restored"`
	}
	err := c.runJSONRPC(context.Background(), "backups-restore", map[string]any{"file": rawFile}, &resp)
	return resp.Restored, err
}

func (c *cliAdminOps) BackupCleanCache() (int, error) {
	var resp struct {
		Cleaned int `json:"cleaned"`
	}
	err := c.runJSONRPC(context.Background(), "clean-cache", nil, &resp)
	return resp.Cleaned, err
}

func (c *cliAdminOps) BackupCleanData(scope string) (int, error) {
	var resp struct {
		Cleaned int `json:"cleaned"`
	}
	err := c.runJSONRPC(context.Background(), "clean-data", map[string]any{"scope": scope}, &resp)
	return resp.Cleaned, err
}

func (c *cliAdminOps) PatchSingle(target, patchID, action string, purgeData bool) (map[string]any, error) {
	var out map[string]any
	err := c.runJSONRPC(context.Background(), "patch-single", map[string]any{
		"target": target, "patchId": patchID, "action": action, "purgeData": purgeData,
	}, &out)
	return out, err
}

func (c *cliAdminOps) PatchBulk(target string, only []string, force bool) (map[string]any, error) {
	var out map[string]any
	err := c.runJSONRPC(context.Background(), "patch-bulk", map[string]any{
		"target": target, "only": only, "force": force,
	}, &out)
	return out, err
}

func (c *cliAdminOps) UnpatchBulk(target string, only []string, purgeData bool) error {
	return c.runJSONRPC(context.Background(), "unpatch-bulk", map[string]any{
		"target": target, "only": only, "purgeData": purgeData,
	}, nil)
}

func (c *cliAdminOps) FetchReleases(ctx context.Context, target string) ([]ReleaseSummary, error) {
	var out []ReleaseSummary
	err := c.runJSONRPC(ctx, "releases", map[string]any{"target": target}, &out)
	return out, err
}

func (c *cliAdminOps) CheckSelfUpdate(ctx context.Context) (any, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return map[string]any{"updateAvailable": false, "latestVersion": "", "currentVersion": ""}, nil
	}
	var out any
	err := c.runJSONRPC(ctx, "self-update-check", nil, &out)
	return out, err
}

func (c *cliAdminOps) ApplySelfUpdate(ctx context.Context) (any, error) {
	var out any
	err := c.runJSONRPC(ctx, "self-update-apply", nil, &out)
	return out, err
}

func (d *DaemonServer) admin() AdminOps {
	if d != nil && d.adminOps != nil {
		return d.adminOps
	}
	return &d.defaultAdmin
}
