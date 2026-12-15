package usage

// TurnRecord represents a single LLM streaming turn's usage, speed, and prompt-cache telemetry.
type TurnRecord struct {
	TS              int64   `json:"ts"`
	CascadeID       string  `json:"cascadeId,omitempty"`
	Account         string  `json:"account"`
	Provider        string  `json:"provider"`
	Model           string  `json:"model"`
	PromptTok       int     `json:"promptTokens"`
	CachedTok       int     `json:"cachedTokens"`
	OutputTok       int     `json:"outputTokens"`
	ThoughtTok      int     `json:"thoughtTokens,omitempty"`
	CacheStatus     string  `json:"cacheStatus,omitempty"` // HIT | MISS | BELOW_MIN
	DurationMs      int64   `json:"durationMs"`
	TokPerSec       float64 `json:"tokPerSec"`
	CostUSD         float64 `json:"costUsd"`
	InputNormalized bool    `json:"inputNormalized,omitempty"`
}

// AuditSession summarizes per-conversation/cascade usage and search metadata.
type AuditSession struct {
	CascadeID string  `json:"cascadeId"`
	Title     string  `json:"title"`
	Account   string  `json:"account"`
	Model     string  `json:"model"`
	Turns     int     `json:"turns"`
	PromptTok int     `json:"promptTokens"`
	CachedTok int     `json:"cachedTokens"`
	OutputTok int     `json:"outputTokens"`
	CostUSD   float64 `json:"costUsd"`
	UpdatedAt int64   `json:"updatedAt"`
}

// RouterTimingRecord represents one line in a conversation's router_timings.jsonl log.
type RouterTimingRecord struct {
	StartedAt       int64   `json:"startedAt,omitempty"`
	EndedAt         int64   `json:"endedAt,omitempty"`
	TS              int64   `json:"ts,omitempty"`
	CascadeID       string  `json:"cascadeId,omitempty"`
	Account         string  `json:"account,omitempty"`
	Provider        string  `json:"provider,omitempty"`
	Model           string  `json:"model,omitempty"`
	InputTokens     int     `json:"inputTokens,omitempty"`
	CacheReadTokens int     `json:"cacheReadTokens,omitempty"`
	OutputTokens    int     `json:"outputTokens,omitempty"`
	ThoughtsTokens  int     `json:"thoughtsTokens,omitempty"`
	TTFTMs          int64   `json:"ttftMs,omitempty"`
	GenMs           int64   `json:"genMs,omitempty"`
	TotalMs         int64   `json:"totalMs,omitempty"`
	StallMs         int64   `json:"stallMs,omitempty"`
	TokPerSec       float64 `json:"tokPerSec,omitempty"`
	E2ETokPerSec    float64 `json:"e2eTokPerSec,omitempty"`
	RateQuality     string  `json:"rateQuality,omitempty"`
	AbortReason     string  `json:"abortReason,omitempty"`
	InputNormalized bool    `json:"inputNormalized,omitempty"`
}

// ScannedBucket aggregates transcript turns by hour/day, account, and model.
type ScannedBucket struct {
	Day          string
	HourKey      string
	MaxTsMs      int64
	Model        string
	AccountEmail string
	Turns        int
	Inp          int
	Cache        int
	Out          int
	Think        int
	Cost         float64
	Save         float64
	Anom         int
	TimedOut     int   `json:"timedOut,omitempty"`
	DecodeMs     int64 `json:"decodeMs,omitempty"`
	E2EMs        int64 `json:"e2eMs,omitempty"`
}

// CacheAnomaly captures a sudden drop in prompt cache hit rate inside a session.
type CacheAnomaly struct {
	CascadeID    string  `json:"cascadeId,omitempty"`
	Title        string  `json:"title,omitempty"`
	AccountEmail string  `json:"accountEmail,omitempty"`
	StepIndex    int     `json:"stepIndex"`
	PrevHitPct   float64 `json:"prevHitPct"`
	HitPct       float64 `json:"hitPct"`
	DropPct      float64 `json:"dropPct"`
	Cause        string  `json:"cause"`
	Timestamp    string  `json:"timestamp,omitempty"`
}

// TurnModelBreakdown aggregates per-model request counts, tokens, and USD cost within a single user prompt turn.
type TurnModelBreakdown struct {
	Model           string  `json:"model"`
	Steps           int     `json:"steps"`
	InputTokens     int     `json:"inputTokens"`
	CacheReadTokens int     `json:"cacheReadTokens"`
	OutputTokens    int     `json:"outputTokens"`
	ThoughtsTokens  int     `json:"thoughtsTokens,omitempty"`
	CostUSD         float64 `json:"costUsd"`
	SavingsUSD      float64 `json:"savingsUsd,omitempty"`
}

// TurnSubStep describes one internal model/tool step inside a single user prompt turn.
type TurnSubStep struct {
	StepIndex       int      `json:"stepIndex"`
	TSMs            int64    `json:"tsMs,omitempty"`
	Model           string   `json:"model"`
	AccountEmail    string   `json:"accountEmail,omitempty"`
	Provider        string   `json:"provider,omitempty"`
	InputTokens     int      `json:"inputTokens"`
	CacheReadTokens int      `json:"cacheReadTokens"`
	OutputTokens    int      `json:"outputTokens"`
	ThoughtsTokens  int      `json:"thoughtsTokens,omitempty"`
	CacheHitPct     float64  `json:"cacheHitPct"`
	CacheStatus     string   `json:"cacheStatus"`
	TTFTMs          int64    `json:"ttftMs,omitempty"`
	StreamMs        int64    `json:"streamMs,omitempty"`
	DurationMs      int64    `json:"durationMs,omitempty"`
	PauseMs         int64    `json:"pauseMs,omitempty"`
	TokPerSec       float64  `json:"tokPerSec"`
	E2ETokPerSec    float64  `json:"e2eTokPerSec,omitempty"`
	RateQuality     string   `json:"rateQuality,omitempty"`
	Tools           []string `json:"tools,omitempty"`
	CostUSD         float64  `json:"costUsd"`
	SavingsUSD      float64  `json:"savingsUsd,omitempty"`
}

// ScannedTurn holds per-turn speed and token telemetry for telemetry popovers and session audit.
type ScannedTurn struct {
	StepIndex         int                  `json:"stepIndex"`
	UserStepIndex     int                  `json:"userStepIndex"`
	TSMs              int64                `json:"tsMs,omitempty"`
	StartedAtMs       int64                `json:"startedAtMs,omitempty"`
	EndedAtMs         int64                `json:"endedAtMs,omitempty"`
	AccountEmail      string               `json:"accountEmail,omitempty"`
	Provider          string               `json:"provider,omitempty"`
	Model             string               `json:"model"`
	Steps             int                  `json:"steps,omitempty"`
	InputTokens       int                  `json:"inputTokens"`
	CacheReadTokens   int                  `json:"cacheReadTokens"`
	OutputTokens      int                  `json:"outputTokens"`
	ThoughtsTokens    int                  `json:"thoughtsTokens,omitempty"`
	CacheHitPct       float64              `json:"cacheHitPct"`
	CacheStatus       string               `json:"cacheStatus"` // hit | miss | below_min
	TokPerSec         float64              `json:"tokPerSec"`
	E2ETokPerSec      float64              `json:"e2eTokPerSec,omitempty"`
	TTFTMs            int64                `json:"ttftMs,omitempty"`
	GenMs             int64                `json:"genMs,omitempty"`
	ToolWaitMs        int64                `json:"toolWaitMs,omitempty"`
	DurationMs        int64                `json:"durationMs,omitempty"`
	PromptWallMs      int64                `json:"promptWallMs,omitempty"`
	AISumMs           int64                `json:"aiSumMs,omitempty"`
	ToolExecMs        int64                `json:"toolExecMs,omitempty"`
	ToolsCount        int                  `json:"toolsCount,omitempty"`
	ToolBreakdown     []NameCount          `json:"toolBreakdown,omitempty"`
	RateQuality       string               `json:"rateQuality,omitempty"`
	CostUSD           float64              `json:"costUsd"`
	SavingsUSD        float64              `json:"savingsUsd"`
	CumulativeCostUSD float64              `json:"cumulativeCostUsd,omitempty"`
	Anomaly           bool                 `json:"anomaly,omitempty"`
	ModelBreakdown    []TurnModelBreakdown `json:"modelBreakdown,omitempty"`
	SubSteps          []TurnSubStep        `json:"subSteps,omitempty"`
}

// NameCount ranks a tool, skill, or project frequency.
type NameCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// FileReadEntry summarizes reads of a workspace file inside a session audit.
type FileReadEntry struct {
	FilePath string   `json:"filePath"`
	Count    int      `json:"count"`
	Ranges   []string `json:"ranges"`
}

// FileEditEntry summarizes edits of a workspace file inside a session audit.
type FileEditEntry struct {
	FilePath string   `json:"filePath"`
	Count    int      `json:"count"`
	Tools    []string `json:"tools,omitempty"`
}

// CommandEntry tracks shell command invocations and exit outcomes.
type CommandEntry struct {
	StepIndex  int    `json:"stepIndex"`
	Command    string `json:"command"`
	Cwd        string `json:"cwd,omitempty"`
	ExitCode   *int   `json:"exitCode"`
	DurationMs int64  `json:"durationMs"`
}

// ErrorEntry records an agent/execution error inside a session transcript.
type ErrorEntry struct {
	StepIndex int    `json:"stepIndex"`
	Message   string `json:"message"`
	Timestamp string `json:"timestamp,omitempty"`
}

// SubagentStat summarizes child subagent session spend and tokens.
type SubagentStat struct {
	SubagentID   string  `json:"subagentId"`
	Role         string  `json:"role"`
	State        string  `json:"state"`
	AccountEmail string  `json:"accountEmail,omitempty"`
	Turns        int     `json:"turns"`
	Tokens       int     `json:"tokens"`
	CacheHitPct  float64 `json:"cacheHitPct"`
	CostUSD      float64 `json:"costUsd"`
}

// SearchResult represents one matching conversation returned by /api/usage/search.
type SearchResult struct {
	CascadeID    string `json:"cascadeId"`
	Title        string `json:"title"`
	Account      string `json:"account"`
	AccountEmail string `json:"accountEmail"`
	Snippet      string `json:"snippet"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// ScannedSession holds cached incrementally-scanned data for one brain conversation directory.
type ScannedSession struct {
	CascadeID      string
	Title          string
	AccountEmail   string
	LastModel      string
	MtimeMs        int64
	Size           int64
	RtSize         int64
	AccKey         string
	IsSubagent     bool
	SubCIDs        []string
	Buckets        []ScannedBucket
	Turns          []ScannedTurn
	TurnsCount     int          `json:"turnsCount,omitempty"`
	LastTurn       *ScannedTurn `json:"lastTurn,omitempty"`
	Anomalies      []CacheAnomaly
	Tools          map[string]int
	Skills         map[string]int
	Projects       map[string]int
	TimedOut       int
	DecodeMs       int64
	E2EMs          int64
	TTFTs          []int64
	TotalInput     int
	TotalCache     int
	TotalOutput    int
	TotalThoughts  int
	TotalCost      float64
	TotalSavings   float64
	LastContext    int
	ContextLimit   int
	LastAbort      string
	QuarantinedCnt int
}

func (ss *ScannedSession) turnCount() int {
	if ss == nil {
		return 0
	}
	if len(ss.Turns) > 0 {
		return len(ss.Turns)
	}
	return ss.TurnsCount
}

func (ss *ScannedSession) lastTurn() *ScannedTurn {
	if ss == nil {
		return nil
	}
	if n := len(ss.Turns); n > 0 {
		return &ss.Turns[n-1]
	}
	return ss.LastTurn
}

// compactSummary drops heavy per-turn slices for long-term in-memory & disk storage across hundreds of sessions.
func (ss *ScannedSession) compactSummary() *ScannedSession {
	if ss == nil {
		return nil
	}
	cp := *ss
	cp.TurnsCount = ss.turnCount()
	if lt := ss.lastTurn(); lt != nil {
		ltCopy := *lt
		ltCopy.ModelBreakdown = append([]TurnModelBreakdown(nil), lt.ModelBreakdown...)
		cp.LastTurn = &ltCopy
	}
	cp.Turns = nil
	if len(cp.TTFTs) > 100 {
		cp.TTFTs = append([]int64(nil), cp.TTFTs[len(cp.TTFTs)-100:]...)
	}
	if len(cp.Anomalies) > 20 {
		cp.Anomalies = append([]CacheAnomaly(nil), cp.Anomalies[len(cp.Anomalies)-20:]...)
	}
	return &cp
}

// AccountMeta holds lightweight provider and context-window metadata loaded from accounts/*.json.
type AccountMeta struct {
	Email               string
	DisplayEmail        string
	Provider            string
	ActiveModel         string
	AvailableModels     []string
	ContextWindow       int
	ModelContextWindows map[string]int
}

// ActiveStreamState tracks a live in-flight SSE stream for Speed & Telemetry UI pills.
type ActiveStreamState struct {
	StreamID      string
	CascadeID     string
	Account       string
	Provider      string
	Model         string
	StartMs       int64
	FirstTokMs    int64
	FirstAnswerMs int64
	LastChunkMs   int64
	ActiveGenMs   int64
	OutBytes      int64
	ThinkBytes    int64
	Phase         string // waiting | thinking | streaming
	StallMs       int64
}
