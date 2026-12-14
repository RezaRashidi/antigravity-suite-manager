package usage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

var (
	reViewFilePath = regexp.MustCompile(`File Path:\s*` + "`" + `?(?:file://)?([^` + "`" + `\n]+)` + "`" + `?`)
	reViewLines    = regexp.MustCompile(`Showing lines (\d+) to (\d+)`)
	reCodeEdit     = regexp.MustCompile(`made by the (\S+) tool to:\s*([^\s\n]+)`)
	reCmdExit      = regexp.MustCompile(`(?i)Command exited with code (-?\d+)`)
)

func strAny(v any) string {
	s, _ := v.(string)
	return s
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func cleanSessionTitle(raw string) string {
	cleaned := CleanTagText(raw)
	if cleaned == "" {
		return ""
	}
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	runes := []rune(cleaned)
	if len(runes) > 80 {
		return string(runes[:80])
	}
	return cleaned
}

func stripOuterQuotes(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var out string
		if json.Unmarshal([]byte(s), &out) == nil {
			return strings.TrimSpace(out)
		}
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

func extractSkillFromPath(fp string) string {
	low := strings.ToLower(fp)
	const marker = "/skills/"
	idx := strings.Index(low, marker)
	if idx < 0 {
		return ""
	}
	rest := fp[idx+len(marker):]
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		return ""
	}
	skill := rest[:slash]
	tail := rest[slash+1:]
	if strings.EqualFold(tail, "SKILL.md") {
		return skill
	}
	return ""
}

func extractProjectFromPath(rawPath string) string {
	p := strings.TrimPrefix(stripOuterQuotes(rawPath), "file://")
	if !strings.HasPrefix(p, "/") {
		return ""
	}
	for _, sys := range []string{"/tmp", "/proc", "/sys", "/dev", "/var", "/usr", "/etc", "/opt"} {
		if p == sys || strings.HasPrefix(p, sys+"/") {
			return ""
		}
	}
	parts := strings.FieldsFunc(p, func(r rune) bool { return r == '/' })
	if len(parts) == 0 {
		return ""
	}
	for _, pt := range parts {
		if strings.HasPrefix(pt, ".antigravity") || pt == ".gemini" {
			return pt
		}
	}
	if parts[0] == "home" && len(parts) >= 4 {
		area := strings.ToLower(parts[2])
		switch area {
		case "projects", "phpstormprojects", "src", "repos", "workspace", "code", "dev", "work", "git":
			return parts[3]
		default:
			return parts[2]
		}
	}
	if len(parts) >= 2 {
		return parts[len(parts)-2]
	}
	return parts[0]
}

func parseArgsMap(raw any) map[string]any {
	switch v := raw.(type) {
	case map[string]any:
		return v
	case string:
		var m map[string]any
		if json.Unmarshal([]byte(v), &m) == nil {
			return m
		}
	}
	return nil
}

type parsedRowArtifacts struct {
	Tools    []string
	Skills   []string
	Projects []string
	Reads    []FileReadEntry
	Edits    []FileEditEntry
	Commands []CommandEntry
	Errors   []ErrorEntry
	FromRes  bool
}

func extractRowArtifacts(row map[string]any) parsedRowArtifacts {
	var out parsedRowArtifacts
	if row == nil {
		return out
	}
	rowType := strings.ToUpper(strings.TrimSpace(strAny(row["type"])))
	content := strAny(row["content"])
	stepIdx := int(asFloat(row["step_index"]))

	if rowType == "ERROR_MESSAGE" || row["error"] != nil {
		msg := strAny(row["error"])
		if msg == "" {
			msg = content
		}
		if msg == "" {
			msg = "Unknown error"
		}
		msg = strings.Join(strings.Fields(msg), " ")
		if len(msg) > 220 {
			msg = msg[:220]
		}
		ts := strAny(row["created_at"])
		if ts == "" {
			ts = strAny(row["timestamp"])
		}
		out.Errors = append(out.Errors, ErrorEntry{StepIndex: stepIdx, Message: msg, Timestamp: ts})
	}

	if tcs, ok := row["tool_calls"].([]any); ok {
		for _, item := range tcs {
			tc, ok := item.(map[string]any)
			if !ok {
				continue
			}
			tName := strings.TrimSpace(strAny(tc["name"]))
			if tName == "" {
				if fn, ok := tc["function"].(map[string]any); ok {
					tName = strings.TrimSpace(strAny(fn["name"]))
				}
			}
			if tName == "" {
				continue
			}
			out.Tools = append(out.Tools, tName)
			args := parseArgsMap(tc["args"])
			if args == nil {
				args = parseArgsMap(tc["arguments"])
			}
			if args == nil {
				if fn, ok := tc["function"].(map[string]any); ok {
					args = parseArgsMap(fn["arguments"])
				}
			}
			if args == nil {
				args = map[string]any{}
			}
			fp := ""
			for _, k := range []string{"Path", "AbsolutePath", "TargetFile", "File", "path"} {
				if s := stripOuterQuotes(strAny(args[k])); s != "" {
					fp = s
					break
				}
			}
			if fp != "" {
				if sk := extractSkillFromPath(fp); sk != "" {
					out.Skills = append(out.Skills, sk)
				}
				if pr := extractProjectFromPath(fp); pr != "" {
					out.Projects = append(out.Projects, pr)
				}
			}
			cwd := ""
			for _, k := range []string{"Cwd", "cwd", "SearchDirectory", "DirectoryPath"} {
				if s := stripOuterQuotes(strAny(args[k])); s != "" {
					cwd = s
					break
				}
			}
			if cwd != "" {
				if pr := extractProjectFromPath(strings.TrimRight(cwd, "/") + "/x"); pr != "" {
					out.Projects = append(out.Projects, pr)
				}
			}

			lowT := strings.ToLower(tName)
			switch lowT {
			case "read_file", "view_file", "read_resource":
				if fp != "" {
					sL := int(asFloat(args["StartLine"]))
					eL := int(asFloat(args["EndLine"]))
					rng := ""
					if sL > 0 && eL > 0 {
						rng = "L" + strconv.Itoa(sL) + "-" + strconv.Itoa(eL)
					}
					out.Reads = append(out.Reads, FileReadEntry{FilePath: fp, Ranges: nonEmptySlice(rng), Count: 1})
				}
			case "mcp_agy-fast_fast_read_slices", "fast_read_slices":
				if slArr, ok := args["slices"].([]any); ok {
					for _, sItem := range slArr {
						sm, _ := sItem.(map[string]any)
						sp := stripOuterQuotes(strAny(sm["path"]))
						if sp != "" {
							out.Reads = append(out.Reads, FileReadEntry{FilePath: sp, Count: 1})
						}
					}
				}
				if lrArr, ok := args["lineRanges"].([]any); ok {
					for _, lrItem := range lrArr {
						parts := strings.SplitN(strAny(lrItem), ":", 2)
						if sp := stripOuterQuotes(parts[0]); sp != "" {
							rng := ""
							if len(parts) == 2 && parts[1] != "" {
								rng = "L" + parts[1]
							}
							out.Reads = append(out.Reads, FileReadEntry{FilePath: sp, Ranges: nonEmptySlice(rng), Count: 1})
						}
					}
				}
			case "mcp_agy-fast_fast_quick_outline", "fast_quick_outline":
				if pArr, ok := args["paths"].([]any); ok {
					for _, pItem := range pArr {
						if sp := stripOuterQuotes(strAny(pItem)); sp != "" {
							out.Reads = append(out.Reads, FileReadEntry{FilePath: sp, Ranges: []string{"outline"}, Count: 1})
						}
					}
				}
			case "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content":
				if fp != "" {
					out.Edits = append(out.Edits, FileEditEntry{FilePath: fp, Count: 1, Tools: []string{tName}})
				}
			case "mcp_agy-fast_fast_apply_edits":
				if eArr, ok := args["edits"].([]any); ok {
					for _, edItem := range eArr {
						em, _ := edItem.(map[string]any)
						if ep := stripOuterQuotes(strAny(em["path"])); ep != "" {
							out.Edits = append(out.Edits, FileEditEntry{FilePath: ep, Count: 1, Tools: []string{tName}})
							if pr := extractProjectFromPath(ep); pr != "" {
								out.Projects = append(out.Projects, pr)
							}
						}
					}
				}
			case "run_command", "mcp_agy-fast_fast_run_checks":
				if cArr, ok := args["commands"].([]any); ok {
					for _, cItem := range cArr {
						cm, _ := cItem.(map[string]any)
						subCmd := stripOuterQuotes(strAny(cm["command"]))
						if subCmd == "" {
							subCmd = stripOuterQuotes(strAny(cm["CommandLine"]))
						}
						if subCmd != "" {
							out.Commands = append(out.Commands, CommandEntry{StepIndex: stepIdx, Command: trimMax(subCmd, 220), Cwd: cwd})
						}
					}
				} else {
					cmd := stripOuterQuotes(strAny(args["CommandLine"]))
					if cmd == "" {
						cmd = stripOuterQuotes(strAny(args["command"]))
					}
					if cmd != "" {
						out.Commands = append(out.Commands, CommandEntry{StepIndex: stepIdx, Command: trimMax(cmd, 220), Cwd: cwd})
					}
				}
			}
		}
	}

	if rowType == "VIEW_FILE" && content != "" {
		if m := reViewFilePath.FindStringSubmatch(content); len(m) == 2 {
			fp := stripOuterQuotes(m[1])
			if sk := extractSkillFromPath(fp); sk != "" {
				out.Skills = append(out.Skills, sk)
			}
			if pr := extractProjectFromPath(fp); pr != "" {
				out.Projects = append(out.Projects, pr)
			}
			rng := ""
			if ml := reViewLines.FindStringSubmatch(content); len(ml) == 3 {
				rng = "L" + ml[1] + "-" + ml[2]
			}
			out.FromRes = true
			out.Reads = append(out.Reads, FileReadEntry{FilePath: fp, Ranges: nonEmptySlice(rng), Count: 1})
		}
	} else if rowType == "CODE_ACTION" && content != "" {
		if m := reCodeEdit.FindStringSubmatch(content); len(m) == 3 {
			fp := strings.TrimRight(stripOuterQuotes(m[2]), ".")
			if pr := extractProjectFromPath(fp); pr != "" {
				out.Projects = append(out.Projects, pr)
			}
			out.FromRes = true
			out.Edits = append(out.Edits, FileEditEntry{FilePath: fp, Count: 1, Tools: []string{m[1]}})
		}
	} else if rowType == "RUN_COMMAND" && content != "" {
		out.FromRes = true
		var ec *int
		if row["exit_code"] != nil {
			v := int(asFloat(row["exit_code"]))
			ec = &v
		} else if m := reCmdExit.FindStringSubmatch(content); len(m) == 2 {
			v, _ := strconv.Atoi(m[1])
			ec = &v
		}
		durMs := int64(asFloat(row["duration_ms"]))
		if durMs <= 0 {
			durMs = int64(asFloat(row["durationMs"]))
		}
		out.Commands = append(out.Commands, CommandEntry{
			StepIndex:  stepIdx,
			Command:    trimMax(strings.Join(strings.Fields(content), " "), 180),
			ExitCode:   ec,
			DurationMs: durMs,
		})
	}
	return out
}

func nonEmptySlice(s string) []string {
	if s == "" {
		return nil
	}
	return []string{s}
}

func trimMax(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	cut := maxLen
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func sortNameCounts(m map[string]int, limit int) []NameCount {
	out := make([]NameCount, 0, len(m))
	for k, v := range m {
		if v > 0 {
			out = append(out, NameCount{Name: k, Count: v})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Name < out[j].Name
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func computeMedianInt64(vals []int64) int64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]int64(nil), vals...)
	sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
	mid := len(cp) / 2
	if len(cp)%2 == 0 {
		return (cp[mid-1] + cp[mid]) / 2
	}
	return cp[mid]
}

func resolveBrainSubagents(brainDir, cid string, scannedMap map[string]*ScannedSession, bindings map[string]string) []SubagentStat {
	subDir := filepath.Join(brainDir, filepath.Base(cid), ".system_generated", "subagents")
	entries, err := os.ReadDir(subDir)
	if err != nil {
		return nil
	}
	out := make([]SubagentStat, 0, len(entries))
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		subID := strings.TrimSuffix(ent.Name(), ".json")
		raw, err := os.ReadFile(filepath.Join(subDir, ent.Name()))
		if err != nil {
			continue
		}
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		role := "Subagent"
		if desc, ok := doc["subagentDescriptor"].(map[string]any); ok {
			if r, _ := desc["role"].(string); r != "" {
				role = r
			}
		} else if r, _ := doc["role"].(string); r != "" {
			role = r
		}
		state := strAny(doc["state"])
		if state == "" {
			state = "DONE"
		}
		em := bindings[subID]
		if em == "" {
			em = bindings[cid]
		}
		stat := SubagentStat{SubagentID: subID, Role: role, State: state, AccountEmail: em}
		if ss := scannedMap[subID]; ss != nil {
			stat.Turns = ss.turnCount()
			stat.Tokens = ss.TotalInput + ss.TotalCache + ss.TotalOutput
			pt := ss.TotalInput + ss.TotalCache
			if pt > 0 {
				stat.CacheHitPct = float64(int(float64(ss.TotalCache)*1000.0/float64(pt)+0.5)) / 10.0
			}
			stat.CostUSD = ss.TotalCost
		}
		out = append(out, stat)
	}
	return out
}
