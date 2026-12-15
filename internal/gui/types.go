package gui

import (
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

// ErrorRecord mirrors entries written to ~/.config/antigravity/logs/errors.jsonl.
type ErrorRecord struct {
	ErrorID          string `json:"errorId"`
	TS               string `json:"ts"`
	LocalTime        string `json:"localTime"`
	Category         string `json:"category"`
	Phase            string `json:"phase,omitempty"`
	CorrID           string `json:"corrId,omitempty"`
	Repeated         int    `json:"repeated,omitempty"`
	Model            string `json:"model"`
	CascadeID        string `json:"cascadeId"`
	Account          string `json:"account"`
	RequestedAccount string `json:"requestedAccount"`
	ActualAccount    string `json:"actualAccount"`
	StatusCode       int    `json:"statusCode"`
	Reason           string `json:"reason"`
	Proxy            string `json:"proxy"`
	Error            string `json:"error"`
}

// InstanceItem describes a detected primary App/IDE or custom clone profile.
type InstanceItem struct {
	ID           string
	Name         string
	Kind         string // "app" | "ide"
	EngineDir    string
	Executable   string
	ProfileDir   string
	Version      string
	Installed    bool
	HistoryMode  string
	SkillsMode   string
	AccountsMode string
	KeyringMode  string
	IsPrimary    bool
}

// RtlConfig mirrors ~/.config/antigravity/rtl_config.json.
type RtlConfig struct {
	IsRTL    bool   `json:"isRTL"`
	ForceRTL bool   `json:"forceRTL"`
	FaFont   string `json:"faFont"`
	EnFont   string `json:"enFont"`
	CodeFont string `json:"codeFont"`
	LH       string `json:"lh"`
	FS       string `json:"fs"`
	FW       string `json:"fw"`
}

// ProxyConfig mirrors ~/.config/antigravity/proxy_config.json.
type ProxyConfig struct {
	Mode string `json:"mode"`
	URL  string `json:"url"`
}

type patchClickSet struct {
	target    string
	patchID   string
	toggle    widget.Bool
	updateBtn widget.Clickable
}

type expFlagSet struct {
	id     string
	label  string
	toggle widget.Bool
}

type releaseBtn struct {
	rel installer.Release
	btn widget.Clickable
}

type accountRowBtns struct {
	email      string
	verifyURL  string
	setActive  widget.Clickable
	setApp     widget.Clickable
	setIde     widget.Clickable
	refreshOne widget.Clickable
	setPrim    widget.Clickable
	moveUp     widget.Clickable
	moveDown   widget.Clickable
	copyVerify widget.Clickable
	remove     widget.Clickable
}

type backupRowBtn struct {
	entry   backups.BackupEntry
	restore widget.Clickable
}

type instanceRowBtn struct {
	inst       InstanceItem
	selectBtn  widget.Clickable
	launchBtn  widget.Clickable
	patchBtn   widget.Clickable
	installBtn widget.Clickable
}

type candBtn struct {
	cand netprobe.Candidate
	btn  widget.Clickable
}

// UsageTotals mirrors totals/allAccountsTotals from /api/usage/dashboard.
type UsageTotals struct {
	Sessions        int     `json:"sessions"`
	Turns           int     `json:"turns"`
	InputTokens     int64   `json:"inputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	TotalTokens     int64   `json:"totalTokens"`
	CostUsd         float64 `json:"costUsd"`
	CacheHitPct     float64 `json:"cacheHitPct"`
}

// UsageModelItem describes per-model token consumption.
type UsageModelItem struct {
	Model           string  `json:"model"`
	Turns           int     `json:"turns"`
	InputTokens     int64   `json:"inputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	TotalTokens     int64   `json:"totalTokens"`
	CostUsd         float64 `json:"costUsd"`
}

// UsageAccountItem describes per-account tokens and its nested per-model breakdown.
type UsageAccountItem struct {
	Email           string           `json:"email"`
	Sessions        int              `json:"sessions"`
	Turns           int              `json:"turns"`
	InputTokens     int64            `json:"inputTokens"`
	CacheReadTokens int64            `json:"cacheReadTokens"`
	OutputTokens    int64            `json:"outputTokens"`
	TotalTokens     int64            `json:"totalTokens"`
	CostUsd         float64          `json:"costUsd"`
	Models          []UsageModelItem `json:"models"`
}

// UsageDailyAccount describes per-account tokens within a single timeline bar.
type UsageDailyAccount struct {
	Email       string  `json:"email"`
	Turns       int     `json:"turns"`
	TotalTokens int64   `json:"totalTokens"`
	CostUsd     float64 `json:"costUsd"`
}

// UsageModelAccountEntry captures exact per-model + per-account consumption inside one timeline bar.
type UsageModelAccountEntry struct {
	Model       string  `json:"model"`
	Account     string  `json:"account"`
	Inp         int64   `json:"inp"`
	Cache       int64   `json:"cache"`
	Out         int64   `json:"out"`
	TotalTokens int64   `json:"totalTokens"`
	Turns       int     `json:"turns"`
	CostUsd     float64 `json:"costUsd"`
}

// UsageDailyBar represents one interactive bar (hour or day) in the adaptive usage timeline chart.
type UsageDailyBar struct {
	Day                string                       `json:"day"`
	Label              string                       `json:"label"`
	Inp                int64                        `json:"inp"`
	Cache              int64                        `json:"cache"`
	Out                int64                        `json:"out"`
	TotalTokens        int64                        `json:"totalTokens"`
	Turns              int                          `json:"turns"`
	CostUsd            float64                      `json:"costUsd"`
	ModelsTokens       map[string]int64             `json:"modelsTokens"`
	Accounts           map[string]UsageDailyAccount `json:"accounts"`
	ModelAccountMatrix []UsageModelAccountEntry     `json:"modelAccountMatrix"`
}

// UsageDashboardData mirrors /api/usage/dashboard JSON response.
type UsageDashboardData struct {
	Range             string             `json:"range"`
	TimelineMode      string             `json:"timelineMode"`
	TimelineLabel     string             `json:"timelineLabel"`
	Totals            UsageTotals        `json:"totals"`
	AllAccountsTotals UsageTotals        `json:"allAccountsTotals"`
	Accounts          []UsageAccountItem `json:"accounts"`
	Models            []UsageModelItem   `json:"models"`
	AllModels         []UsageModelItem   `json:"allModels"`
	DailySeries       []UsageDailyBar    `json:"dailySeries"`
	TimelineSeries    []UsageDailyBar    `json:"timelineSeries"`
}

type usageBarBtn struct {
	bar UsageDailyBar
	btn widget.Clickable
}

type asyncJob struct {
	label string
	fn    func() (string, error)
}

var expDefaultsCatalog = []struct {
	id         string
	label      string
	defaultVal bool
}{
	{"enable-input-draft-persistence", "Input Draft Persistence", true},
	{"configure-artifact-width", "Configurable Artifact Width", true},
	{"enable-conversation-forking", "Conversation Forking", true},
	{"enable-fork-in-new-worktree", "Fork in New Worktree", true},
	{"enable-fork-at-historical-step", "Fork at Historical Step", true},
	{"enable-context-usage-indicator", "Context Usage Indicator", true},
	{"enable-cost-accumulator", "Real USD Cost Accumulator", true},
	{"enable-pricing-fallback", "Fallback Pricing for Unknown Models", true},
	{"enable-orchestrator-model-selection", "Orchestrator Model Selection", true},
	{"enable-resource-manager", "Resource Manager", true},
	{"enable-thinking-stall-watchdog", "Thinking Stall Watchdog", true},
	{"enable-auto-recover-stall", "Auto-Recover Thinking Stall", true},
	{"enable-clean-copy-and-save", "Clean Copy & Save Responses", true},
	{"enable-lan-chat-share", "LAN Chat Share Gateway", true},
	{"enable-fulltext-search", "Fulltext Search", true},
	{"enable-speed-telemetry", "Speed Telemetry", true},
	{"enable-open-in-ide-button", "Open in IDE Button", true},
	{"enable-compact-layout", "Compact Layout", false},
}
