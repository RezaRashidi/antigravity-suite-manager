package usage

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

func readLineReusable(r *bufio.Reader, overflow *bytes.Buffer) (line []byte, complete bool, err error) {
	frag, e := r.ReadSlice('\n')
	if e != bufio.ErrBufferFull {
		return frag, len(frag) > 0 && frag[len(frag)-1] == '\n', e
	}
	overflow.Reset()
	overflow.Write(frag)
	for e == bufio.ErrBufferFull {
		frag, e = r.ReadSlice('\n')
		overflow.Write(frag)
	}
	b := overflow.Bytes()
	return b, len(b) > 0 && b[len(b)-1] == '\n', e
}

type transcriptStepCache struct {
	tPath         string
	offset        int64
	size          int64
	mtimeMs       int64
	title         string
	fallbackTitle string
	steps         []timingStepCandidate
	seenSteps     map[string]bool
	lastUserStep  int
	nextUserStep  int
	userBounds    map[int][2]int64
	extraTools    map[int][]string
	tools         map[string]int
	skills        map[string]int
	projects      map[string]int
	lastUsed      time.Time
}

func extractSystemMessageTitle(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(strings.ToLower(trimmed), "<user_request>") {
		return cleanSessionTitle(trimmed)
	}
	if idx := strings.Index(trimmed, "[Message]"); idx >= 0 {
		sub := trimmed[idx:]
		if cIdx := strings.Index(sub, "content="); cIdx >= 0 {
			rest := sub[cIdx+len("content="):]
			if endIdx := strings.Index(strings.ToLower(rest), "</system_message>"); endIdx >= 0 {
				rest = rest[:endIdx]
			}
			if clean := cleanSessionTitle(rest); clean != "" {
				return clean
			}
		}
	}
	const preamble = "the following is a <system_message>"
	if strings.HasPrefix(strings.ToLower(trimmed), preamble) {
		if nl := strings.Index(trimmed, "\n\n"); nl >= 0 {
			trimmed = strings.TrimSpace(trimmed[nl+2:])
		}
	}
	const sysOpen = "<system_message>"
	const sysClose = "</system_message>"
	low := strings.ToLower(trimmed)
	if sIdx := strings.Index(low, sysOpen); sIdx >= 0 {
		inner := trimmed[sIdx+len(sysOpen):]
		if eIdx := strings.Index(strings.ToLower(inner), sysClose); eIdx >= 0 {
			inner = inner[:eIdx]
		}
		trimmed = strings.TrimSpace(inner)
	}
	if trimmed == "" ||
		strings.HasPrefix(trimmed, "The following system message was injected by a SessionStart hook:") ||
		strings.HasPrefix(trimmed, "[agy-fast startup snapshot]") ||
		strings.HasPrefix(strings.ToLower(trimmed), preamble) {
		return ""
	}
	return cleanSessionTitle(trimmed)
}

func cloneStringIntMap(src map[string]int) map[string]int {
	dst := make(map[string]int, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func cloneStepCache(c *transcriptStepCache) *transcriptStepCache {
	if c == nil {
		return nil
	}
	cp := *c
	cp.steps = append([]timingStepCandidate(nil), c.steps...)
	cp.seenSteps = make(map[string]bool, len(c.seenSteps))
	for k, v := range c.seenSteps {
		cp.seenSteps[k] = v
	}
	cp.tools = cloneStringIntMap(c.tools)
	cp.skills = cloneStringIntMap(c.skills)
	cp.projects = cloneStringIntMap(c.projects)
	if len(c.userBounds) > 0 {
		cp.userBounds = make(map[int][2]int64, len(c.userBounds))
		for k, v := range c.userBounds {
			cp.userBounds[k] = v
		}
	}
	if len(c.extraTools) > 0 {
		cp.extraTools = make(map[int][]string, len(c.extraTools))
		for k, v := range c.extraTools {
			cp.extraTools[k] = append([]string(nil), v...)
		}
	}
	return &cp
}

func readTranscriptStepsIncremental(prev *transcriptStepCache, tPath string, mtimeMs, size int64, hasTimings bool) (*transcriptStepCache, bool) {
	if prev != nil && prev.tPath == tPath && prev.size == size && prev.mtimeMs == mtimeMs {
		return prev, true
	}
	var c *transcriptStepCache
	if prev != nil && prev.tPath == tPath && size >= prev.offset && prev.offset > 0 && size >= prev.size {
		c = cloneStepCache(prev)
	} else {
		c = &transcriptStepCache{
			tPath:        tPath,
			seenSteps:    map[string]bool{},
			lastUserStep: -1,
			userBounds:   map[int][2]int64{},
			extraTools:   map[int][]string{},
			tools:        map[string]int{},
			skills:       map[string]int{},
			projects:     map[string]int{},
		}
	}

	f, err := os.Open(tPath)
	if err != nil {
		return nil, false
	}
	defer f.Close()

	if c.offset > 0 {
		if _, err := f.Seek(c.offset, io.SeekStart); err != nil {
			return nil, false
		}
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	var lineBuf bytes.Buffer
	var consumed int64
	for {
		line, complete, rErr := readLineReusable(reader, &lineBuf)
		if !complete {
			if rErr != io.EOF || !json.Valid(bytes.TrimSpace(line)) {
				break
			}
		}
		consumed += int64(len(line))
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) >= 4 {
			var row summaryLine
			if json.Unmarshal(trimmed, &row) == nil {
				rowType := strings.ToLower(strings.TrimSpace(row.Type))
				role := strings.ToLower(strings.TrimSpace(row.Role))
				stepIdx := 0
				hasStepIdx := row.StepIndex != nil
				if hasStepIdx {
					stepIdx = int(*row.StepIndex)
				}

				extractSummaryArtifacts(&row, c.tools, c.skills, c.projects)

				if rowType == "user_input" || role == "user" || role == "user_input" || row.UserInput != "" {
					if hasStepIdx {
						c.lastUserStep = stepIdx
						if stepIdx >= c.nextUserStep {
							c.nextUserStep = stepIdx + 1
						}
					} else {
						c.lastUserStep = c.nextUserStep
						c.nextUserStep++
					}
					trackStepCacheRowPromptMeta(c, &row, true, false)
					if c.title == "" {
						rawTxt := string(row.UserInput)
						if rawTxt == "" {
							rawTxt = string(row.Text)
						}
						if rawTxt == "" {
							rawTxt = string(row.Content)
						}
						if clean := cleanSessionTitle(rawTxt); clean != "" {
							c.title = clean
						}
					}
				} else if rowType == "system_message" {
					if c.lastUserStep < 0 {
						if hasStepIdx {
							c.lastUserStep = stepIdx
							if stepIdx >= c.nextUserStep {
								c.nextUserStep = stepIdx + 1
							}
						} else {
							c.lastUserStep = c.nextUserStep
							c.nextUserStep++
						}
					}
					if c.title == "" && c.fallbackTitle == "" {
						rawTxt := string(row.Content)
						if rawTxt == "" {
							rawTxt = string(row.Text)
						}
						if clean := extractSystemMessageTitle(rawTxt); clean != "" {
							c.fallbackTitle = clean
						}
					}
				} else if rowType == "" || rowType == "planner_response" || role == "assistant" || role == "model" {
					hasIn := row.InputTokens != nil
					hasCr := row.CacheReadTokens != nil
					hasOut := row.OutputTokens != nil
					hasTh := row.ThoughtsTokens != nil || row.ReasoningTokens != nil
					hasCand := false
					if hasIn || hasCr || hasOut || hasTh || (rowType == "planner_response" && hasTimings) {
						hasCand = true
						sk := "u:" + strconv.Itoa(len(c.seenSteps)+1)
						if hasStepIdx {
							sk = "s:" + strconv.Itoa(stepIdx)
							if stepIdx >= c.nextUserStep {
								c.nextUserStep = stepIdx + 1
							}
						}
						if !c.seenSteps[sk] {
							c.seenSteps[sk] = true
							tsMs, tsRaw := parseRawTS(row.CreatedAt)
							if tsMs == 0 {
								tsMs, tsRaw = parseRawTS(row.Timestamp)
							}
							rowInp, rowCr, rowOut, rowThink := 0, 0, 0, 0
							if row.InputTokens != nil {
								rowInp = maxInt(0, int(*row.InputTokens))
							}
							if row.CacheReadTokens != nil {
								rowCr = maxInt(0, int(*row.CacheReadTokens))
							}
							if row.OutputTokens != nil {
								rowOut = maxInt(0, int(*row.OutputTokens))
							}
							if row.ThoughtsTokens != nil {
								rowThink = maxInt(0, int(*row.ThoughtsTokens))
							}
							if row.ReasoningTokens != nil {
								rowThink = maxInt(rowThink, int(*row.ReasoningTokens))
							}
							c.steps = append(c.steps, timingStepCandidate{
								StepIndex: stepIdx,
								UStep:     c.lastUserStep,
								TSMs:      tsMs,
								TSRaw:     tsRaw,
								RowInp:    rowInp,
								RowCr:     rowCr,
								RowOut:    rowOut,
								RowThink:  rowThink,
								RowModel:  strings.TrimSpace(row.Model),
								Tools:     extractStepToolNames(&row),
							})
						}
					}
					trackStepCacheRowPromptMeta(c, &row, false, hasCand)
				} else {
					trackStepCacheRowPromptMeta(c, &row, false, false)
				}
			}
		}
		if rErr != nil {
			break
		}
	}
	c.offset += consumed
	c.size = size
	c.mtimeMs = mtimeMs
	c.lastUsed = time.Now()
	return c, true
}

func normalizeRTUncachedInput(st timingStepCandidate, rt RouterTimingRecord) int {
	if rt.InputNormalized {
		return rt.InputTokens
	}
	if rt.CacheReadTokens > 0 && rt.InputTokens >= rt.CacheReadTokens {
		if st.RowInp > 0 && st.RowCr > 0 && rt.InputTokens == st.RowInp+st.RowCr {
			return rt.InputTokens - rt.CacheReadTokens
		}
		if rt.Provider != "" {
			return rt.InputTokens - rt.CacheReadTokens
		}
	}
	return rt.InputTokens
}

type auditDetailCache struct {
	tPath            string
	offset           int64
	size             int64
	mtimeMs          int64
	createdAt        string
	updatedAt        string
	toolMap          map[string]int
	skillMap         map[string]int
	projMap          map[string]int
	readMap          map[string]*FileReadEntry
	editMap          map[string]*FileEditEntry
	commands         []*CommandEntry
	pendingCmds      []*CommandEntry
	errorsList       []ErrorEntry
	seenPlannerReads map[string]bool
	seenPlannerEdits map[string]bool
	lastUsed         time.Time
}

func readAuditDetailIncremental(prev *auditDetailCache, tPath string) *auditDetailCache {
	st, err := os.Stat(tPath)
	if err != nil {
		return nil
	}
	size := st.Size()
	mtimeMs := st.ModTime().UnixMilli()
	if prev != nil && prev.tPath == tPath && prev.size == size && prev.mtimeMs == mtimeMs {
		return prev
	}

	var c *auditDetailCache
	if prev != nil && prev.tPath == tPath && size >= prev.offset && prev.offset > 0 && size >= prev.size {
		c = prev
	} else {
		c = &auditDetailCache{
			tPath:            tPath,
			toolMap:          map[string]int{},
			skillMap:         map[string]int{},
			projMap:          map[string]int{},
			readMap:          map[string]*FileReadEntry{},
			editMap:          map[string]*FileEditEntry{},
			seenPlannerReads: map[string]bool{},
			seenPlannerEdits: map[string]bool{},
		}
	}

	f, err := os.Open(tPath)
	if err != nil {
		return c
	}
	defer f.Close()
	if c.offset > 0 {
		if _, err := f.Seek(c.offset, io.SeekStart); err != nil {
			return c
		}
	}
	reader := bufio.NewReaderSize(f, 64*1024)
	var lineBuf bytes.Buffer
	var consumed int64
	for {
		line, complete, rErr := readLineReusable(reader, &lineBuf)
		if !complete {
			if rErr != io.EOF || !json.Valid(bytes.TrimSpace(line)) {
				break
			}
		}
		consumed += int64(len(line))
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) >= 4 {
			var row map[string]any
			if json.Unmarshal(trimmed, &row) == nil {
				ts := strAny(row["created_at"])
				if ts == "" {
					ts = strAny(row["timestamp"])
				}
				if ts != "" && c.createdAt == "" {
					c.createdAt = ts
				}
				if ts != "" {
					c.updatedAt = ts
				}
				art := extractRowArtifacts(row)
				for _, t := range art.Tools {
					c.toolMap[t]++
				}
				for _, sk := range art.Skills {
					c.skillMap[sk]++
				}
				for _, pr := range art.Projects {
					c.projMap[pr]++
				}
				c.errorsList = append(c.errorsList, art.Errors...)

				for _, fr := range art.Reads {
					if !art.FromRes {
						c.seenPlannerReads[fr.FilePath] = true
					} else if c.seenPlannerReads[fr.FilePath] {
						continue
					}
					cur := c.readMap[fr.FilePath]
					if cur == nil {
						cur = &FileReadEntry{FilePath: fr.FilePath, Ranges: []string{}}
						c.readMap[fr.FilePath] = cur
					}
					cur.Count++
					for _, rng := range fr.Ranges {
						if rng != "" && len(cur.Ranges) < 8 && !containsStr(cur.Ranges, rng) {
							cur.Ranges = append(cur.Ranges, rng)
						}
					}
				}
				for _, fe := range art.Edits {
					if !art.FromRes {
						c.seenPlannerEdits[fe.FilePath] = true
					} else if c.seenPlannerEdits[fe.FilePath] {
						continue
					}
					cur := c.editMap[fe.FilePath]
					if cur == nil {
						cur = &FileEditEntry{FilePath: fe.FilePath}
						c.editMap[fe.FilePath] = cur
					}
					cur.Count++
					for _, tl := range fe.Tools {
						if tl != "" && !containsStr(cur.Tools, tl) {
							cur.Tools = append(cur.Tools, tl)
						}
					}
				}
				cmdStartMs := parseTSMillis(row["created_at"])
				if cmdStartMs == 0 {
					cmdStartMs = parseTSMillis(row["timestamp"])
				}
				for _, cmd := range art.Commands {
					cp := cmd
					if !art.FromRes {
						if cp.DurationMs == 0 && cmdStartMs > 0 {
							cp.DurationMs = -cmdStartMs
						}
						c.commands = append(c.commands, &cp)
						c.pendingCmds = append(c.pendingCmds, &cp)
					} else if len(c.pendingCmds) > 0 {
						target := c.pendingCmds[0]
						c.pendingCmds = c.pendingCmds[1:]
						if cp.ExitCode != nil {
							target.ExitCode = cp.ExitCode
						}
						if cp.DurationMs > 0 {
							target.DurationMs = cp.DurationMs
						} else if target.DurationMs < 0 && cmdStartMs > 0 {
							if d := cmdStartMs - (-target.DurationMs); d >= 0 {
								target.DurationMs = d
							} else {
								target.DurationMs = 0
							}
						} else if target.DurationMs < 0 {
							target.DurationMs = 0
						}
					} else {
						c.commands = append(c.commands, &cp)
					}
				}
			}
		}
		if rErr != nil {
			break
		}
	}
	c.offset += consumed
	c.size = size
	c.mtimeMs = mtimeMs
	c.lastUsed = time.Now()
	return c
}
