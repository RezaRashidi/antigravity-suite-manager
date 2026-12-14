package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type experimentsConfigCache struct {
	mu     sync.Mutex
	path   string
	exists bool
	mtime  int64
	size   int64
	flags  map[string]any
	cfg    map[string]any
}

var cachedExperimentsCfg experimentsConfigCache

func invalidateExperimentsConfigCache() {
	cachedExperimentsCfg.mu.Lock()
	cachedExperimentsCfg.path = ""
	cachedExperimentsCfg.mtime = 0
	cachedExperimentsCfg.size = -1
	cachedExperimentsCfg.mu.Unlock()
}

func cloneShallowMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func readExperimentsConfigMap() map[string]any {
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	fi, statErr := os.Stat(fp)
	var mtime, size int64
	exists := statErr == nil
	if exists {
		mtime = fi.ModTime().UnixNano()
		size = fi.Size()
	}

	cachedExperimentsCfg.mu.Lock()
	if cachedExperimentsCfg.path == fp && cachedExperimentsCfg.exists == exists &&
		cachedExperimentsCfg.mtime == mtime && cachedExperimentsCfg.size == size &&
		cachedExperimentsCfg.flags != nil && cachedExperimentsCfg.cfg != nil {
		fCopy := cloneShallowMap(cachedExperimentsCfg.flags)
		cCopy := cloneShallowMap(cachedExperimentsCfg.cfg)
		cachedExperimentsCfg.mu.Unlock()
		return map[string]any{"flags": fCopy, "config": cCopy, "catalog": features.Catalog()}
	}
	cachedExperimentsCfg.mu.Unlock()

	flags := map[string]any{
		"enable-input-draft-persistence":      true,
		"configure-artifact-width":            true,
		"enable-enhanced-file-viewer":         true,
		"enable-open-with":                    true,
		"enable-conversation-groups":          true,
		"enable-open-in-ide-button":           true,
		"enable-fulltext-search":              true,
		"enable-file-context-menu":            true,
		"enable-clean-copy-and-save":          true,
		"enable-lan-chat-share":               true,
		"enable-conversation-forking":         true,
		"enable-fork-in-new-worktree":         true,
		"enable-fork-at-historical-step":      true,
		"conversationForking":                 true,
		"enable-context-usage-indicator":      true,
		"enable-cost-accumulator":             true,
		"enable-pricing-fallback":             true,
		"enable-resource-manager":             true,
		"enable-speed-telemetry":              true,
		"enable-orchestrator-model-selection": true,
		"enable-thinking-stall-watchdog":      true,
		"enable-auto-recover-stall":           true,
	}
	cfg := map[string]any{
		"artifactWidth":    "default",
		"sidebarChatLimit": 0,
		"contextTarget":    0,
		"defaultModelPricing": map[string]float64{
			"input":     2.0,
			"output":    12.0,
			"cacheRead": 0.2,
		},
	}
	if exists {
		if raw, err := os.ReadFile(fp); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				if fMap, ok := parsed["flags"].(map[string]any); ok {
					for k, v := range fMap {
						if b, ok := v.(bool); ok {
							flags[k] = b
						}
					}
				}
				if cMap, ok := parsed["config"].(map[string]any); ok {
					for k, v := range cMap {
						cfg[k] = v
					}
				}
			}
		}
	}

	cachedExperimentsCfg.mu.Lock()
	cachedExperimentsCfg.path = fp
	cachedExperimentsCfg.exists = exists
	cachedExperimentsCfg.mtime = mtime
	cachedExperimentsCfg.size = size
	cachedExperimentsCfg.flags = cloneShallowMap(flags)
	cachedExperimentsCfg.cfg = cloneShallowMap(cfg)
	cachedExperimentsCfg.mu.Unlock()
	return map[string]any{"flags": flags, "config": cfg, "catalog": features.Catalog()}
}

func discoverDefaultLSBinary() string {
	for _, p := range []string{
		os.Getenv("ANTIGRAVITY_LS_BINARY"),
		"/opt/Antigravity-x64/resources/bin/language_server",
		"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64.bin",
		"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64",
	} {
		if p != "" {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p
			}
		}
	}
	return ""
}
