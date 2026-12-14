package usage

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

type cappedText string

func (c *cappedText) UnmarshalJSON(data []byte) error {
	if len(data) == 0 || string(data) == "null" {
		*c = ""
		return nil
	}
	if data[0] != '"' {
		return nil
	}
	if len(data) > 16384 {
		limit := 8192
		if limit > len(data)-1 {
			limit = len(data) - 1
		}
		if bs := bytes.LastIndexByte(data[:limit], '\\'); bs >= limit-6 && bs > 0 {
			limit = bs
		}
		for i := 0; i < 4 && limit > 1; i++ {
			var s string
			cand := make([]byte, limit+1)
			copy(cand, data[:limit])
			cand[limit] = '"'
			if json.Unmarshal(cand, &s) == nil {
				*c = cappedText(s)
				return nil
			}
			limit--
		}
		*c = ""
		return nil
	}
	var s string
	if json.Unmarshal(data, &s) == nil {
		if len(s) > 8192 {
			cut := 8192
			for cut > 0 && !utf8.RuneStart(s[cut]) {
				cut--
			}
			s = s[:cut]
		}
		*c = cappedText(s)
	}
	return nil
}

type summaryApplyEdit struct {
	Path string `json:"path"`
}

type summaryToolArgs struct {
	Path            string             `json:"Path"`
	PathLower       string             `json:"path"`
	AbsolutePath    string             `json:"AbsolutePath"`
	TargetFile      string             `json:"TargetFile"`
	File            string             `json:"File"`
	Cwd             string             `json:"Cwd"`
	CwdLower        string             `json:"cwd"`
	SearchDirectory string             `json:"SearchDirectory"`
	DirectoryPath   string             `json:"DirectoryPath"`
	Edits           []summaryApplyEdit `json:"edits"`
}

func (a *summaryToolArgs) firstPath() string {
	for _, s := range []string{a.Path, a.AbsolutePath, a.TargetFile, a.File, a.PathLower} {
		if c := stripOuterQuotes(s); c != "" {
			return c
		}
	}
	return ""
}

func (a *summaryToolArgs) firstCwd() string {
	for _, s := range []string{a.Cwd, a.CwdLower, a.SearchDirectory, a.DirectoryPath} {
		if c := stripOuterQuotes(s); c != "" {
			return c
		}
	}
	return ""
}

type summaryToolCall struct {
	Name      string          `json:"name"`
	Args      summaryToolArgs `json:"args"`
	Arguments json.RawMessage `json:"arguments"`
	Function  struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	} `json:"function"`
}

type summaryLine struct {
	Type            string            `json:"type"`
	Source          string            `json:"source"`
	Role            string            `json:"role"`
	Model           string            `json:"model"`
	StepIndex       *float64          `json:"step_index"`
	CreatedAt       json.RawMessage   `json:"created_at"`
	Timestamp       json.RawMessage   `json:"timestamp"`
	InputTokens     *float64          `json:"input_tokens"`
	CacheReadTokens *float64          `json:"cache_read_tokens"`
	OutputTokens    *float64          `json:"output_tokens"`
	ThoughtsTokens  *float64          `json:"thoughts_tokens"`
	ReasoningTokens *float64          `json:"reasoning_tokens"`
	UserInput       cappedText        `json:"user_input"`
	Text            cappedText        `json:"text"`
	Content         cappedText        `json:"content"`
	TruncatedFields []string          `json:"truncated_fields"`
	ToolCalls       []summaryToolCall `json:"tool_calls"`
}

func parseRawTS(raw json.RawMessage) (int64, string) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, ""
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			return parseTSMillis(s), s
		}
		return 0, ""
	}
	var f float64
	if json.Unmarshal(trimmed, &f) == nil {
		return parseTSMillis(f), string(trimmed)
	}
	return 0, ""
}

func decodeToolArgsRaw(dst *summaryToolArgs, raw json.RawMessage) {
	tr := bytes.TrimSpace(raw)
	if len(tr) < 2 {
		return
	}
	if tr[0] == '"' {
		var s string
		if json.Unmarshal(tr, &s) == nil {
			tr = bytes.TrimSpace([]byte(s))
		}
	}
	if len(tr) >= 2 && tr[0] == '{' {
		_ = json.Unmarshal(tr, dst)
	}
}

func extractSummaryArtifacts(row *summaryLine, tools, skills, projects map[string]int) {
	for i := range row.ToolCalls {
		tc := &row.ToolCalls[i]
		tName := strings.TrimSpace(tc.Name)
		if tName == "" {
			tName = strings.TrimSpace(tc.Function.Name)
		}
		if tName == "" {
			continue
		}
		tools[tName]++
		args := tc.Args
		if args.firstPath() == "" && args.firstCwd() == "" && len(args.Edits) == 0 {
			if len(tc.Arguments) > 0 {
				decodeToolArgsRaw(&args, tc.Arguments)
			} else if len(tc.Function.Arguments) > 0 {
				decodeToolArgsRaw(&args, tc.Function.Arguments)
			}
		}
		if fp := args.firstPath(); fp != "" {
			if sk := extractSkillFromPath(fp); sk != "" {
				skills[sk]++
			}
			if pr := extractProjectFromPath(fp); pr != "" {
				projects[pr]++
			}
		}
		if cwd := args.firstCwd(); cwd != "" {
			if pr := extractProjectFromPath(strings.TrimRight(cwd, "/") + "/x"); pr != "" {
				projects[pr]++
			}
		}
		if strings.EqualFold(tName, "mcp_agy-fast_fast_apply_edits") {
			for _, ed := range args.Edits {
				if ep := stripOuterQuotes(ed.Path); ep != "" {
					if pr := extractProjectFromPath(ep); pr != "" {
						projects[pr]++
					}
				}
			}
		}
	}
	rowType := strings.ToUpper(strings.TrimSpace(row.Type))
	content := string(row.Content)
	if content == "" {
		return
	}
	if rowType == "VIEW_FILE" {
		if m := reViewFilePath.FindStringSubmatch(content); len(m) == 2 {
			fp := stripOuterQuotes(m[1])
			if sk := extractSkillFromPath(fp); sk != "" {
				skills[sk]++
			}
			if pr := extractProjectFromPath(fp); pr != "" {
				projects[pr]++
			}
		}
	} else if rowType == "CODE_ACTION" {
		if m := reCodeEdit.FindStringSubmatch(content); len(m) == 3 {
			fp := strings.TrimRight(stripOuterQuotes(m[2]), ".")
			if pr := extractProjectFromPath(fp); pr != "" {
				projects[pr]++
			}
		}
	}
}
