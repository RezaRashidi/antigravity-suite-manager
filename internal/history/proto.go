// Package history synchronizes, merges, and migrates Antigravity conversations, SQLite states, and Protobuf summaries.
package history

import (
	"encoding/base64"
	"strings"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

const (
	// DefaultWorkspaceURI matches Antigravity fallback workspace URI when unknown.
	DefaultWorkspaceURI = "file:///home/user"
	// DefaultProjectID matches Antigravity fallback project identifier when unknown.
	DefaultProjectID = "default-project"
)

// CascadeSummary holds decoded metadata from a CascadeTrajectorySummary Protobuf payload.
type CascadeSummary struct {
	UUID           string   `json:"uuid"`
	Title          string   `json:"title"`
	Summary        string   `json:"summary"`
	StepCount      uint64   `json:"stepCount"`
	LastUserStep   uint64   `json:"lastUserStep"`
	LastModified   string   `json:"lastModified,omitempty"`
	CreatedAt      string   `json:"createdAt,omitempty"`
	LastUserInput  string   `json:"lastUserInput,omitempty"`
	WorkspaceURIs  []string `json:"workspaceUris,omitempty"`
	ProjectID      string   `json:"projectId,omitempty"`
	Pinned         bool     `json:"pinned,omitempty"`
	Archived       bool     `json:"archived,omitempty"`
	Source         uint64   `json:"source,omitempty"`
	TrajectoryType uint64   `json:"trajectoryType,omitempty"`
}

func appendBytesField(b []byte, num protowire.Number, val []byte) []byte {
	b = protowire.AppendTag(b, num, protowire.BytesType)
	return protowire.AppendBytes(b, val)
}

func appendVarintField(b []byte, num protowire.Number, val uint64) []byte {
	b = protowire.AppendTag(b, num, protowire.VarintType)
	return protowire.AppendVarint(b, val)
}

func encodeTimestamp(ts time.Time) []byte {
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	var out []byte
	out = appendVarintField(out, 1, uint64(ts.Unix()))
	if ns := ts.Nanosecond(); ns > 0 {
		out = appendVarintField(out, 2, uint64(ns))
	}
	return out
}

func decodeTimestamp(raw []byte) string {
	var sec int64
	var nsec int64
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.VarintType {
			v, m := protowire.ConsumeVarint(b)
			if m < 0 {
				break
			}
			b = b[m:]
			if num == 1 {
				sec = int64(v)
			} else if num == 2 {
				nsec = int64(v)
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
	if sec <= 0 {
		return ""
	}
	return time.Unix(sec, nsec).UTC().Format(time.RFC3339)
}

// BuildCascadeSummary serializes conversation metadata into a Protobuf CascadeTrajectorySummary binary.
func BuildCascadeSummary(s CascadeSummary) []byte {
	now := time.Now().UTC()
	modT := parseFlexibleTime(s.LastModified, now)
	creT := parseFlexibleTime(s.CreatedAt, modT)
	inpT := parseFlexibleTime(s.LastUserInput, modT)
	tsMod, tsCre, tsInp := encodeTimestamp(modT), encodeTimestamp(creT), encodeTimestamp(inpT)

	summaryText := strings.TrimSpace(s.Summary)
	if summaryText == "" {
		summaryText = strings.TrimSpace(s.Title)
	}
	if summaryText == "" {
		summaryText = "Conversation"
	}
	titleText := strings.TrimSpace(s.Title)
	if titleText == "" {
		titleText = summaryText
	}
	steps := s.StepCount
	if steps == 0 {
		steps = 1
	}
	lastUser := s.LastUserStep
	if lastUser == 0 && steps > 0 {
		lastUser = steps - 1
	}

	var out []byte
	out = appendBytesField(out, 1, []byte(summaryText))
	out = appendVarintField(out, 2, steps)
	out = appendBytesField(out, 3, tsMod)
	out = appendBytesField(out, 4, []byte(s.UUID))
	out = appendVarintField(out, 5, 1)
	out = appendBytesField(out, 7, tsCre)
	for _, w := range s.WorkspaceURIs {
		if w != "" {
			var sw []byte
			sw = appendBytesField(sw, 1, []byte(w))
			sw = appendBytesField(sw, 2, []byte(w))
			out = appendBytesField(out, 9, sw)
		}
	}
	out = appendBytesField(out, 10, tsInp)
	var ann []byte
	ann = appendBytesField(ann, 1, []byte(titleText))
	ann = appendBytesField(ann, 7, tsMod)
	if s.Pinned {
		ann = appendVarintField(ann, 12, 1)
	}
	if s.Archived {
		ann = appendVarintField(ann, 4, 1)
	}
	out = appendBytesField(out, 15, ann)
	out = appendVarintField(out, 16, lastUser)

	var meta []byte
	if len(s.WorkspaceURIs) > 0 && s.WorkspaceURIs[0] != "" {
		var sw []byte
		sw = appendBytesField(sw, 1, []byte(s.WorkspaceURIs[0]))
		sw = appendBytesField(sw, 2, []byte(s.WorkspaceURIs[0]))
		meta = appendBytesField(meta, 1, sw)
		meta = appendBytesField(meta, 7, []byte(s.WorkspaceURIs[0]))
	}
	meta = appendBytesField(meta, 2, tsCre)
	meta = appendBytesField(meta, 6, []byte(s.UUID))
	if s.ProjectID != "" {
		meta = appendBytesField(meta, 18, []byte(s.ProjectID))
	}
	out = appendBytesField(out, 17, meta)
	if s.Source != 0 {
		out = appendVarintField(out, 20, s.Source)
	}
	out = appendVarintField(out, 22, 4)
	return out
}

// ParseCascadeSummary parses a Protobuf CascadeTrajectorySummary binary using bounds-checked protowire.
func ParseCascadeSummary(raw []byte) CascadeSummary {
	var cs CascadeSummary
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		switch typ {
		case protowire.VarintType:
			v, m := protowire.ConsumeVarint(b)
			if m < 0 {
				return cs
			}
			b = b[m:]
			switch num {
			case 2:
				cs.StepCount = v
			case 16:
				cs.LastUserStep = v
			case 20:
				cs.Source = v
			case 22:
				cs.TrajectoryType = v
			}
		case protowire.BytesType:
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return cs
			}
			b = b[m:]
			switch num {
			case 1:
				cs.Summary = string(v)
			case 3:
				cs.LastModified = decodeTimestamp(v)
			case 4:
				cs.UUID = string(v)
			case 7:
				cs.CreatedAt = decodeTimestamp(v)
			case 9:
				parseWorkspaceSubmsg(v, &cs)
			case 10:
				cs.LastUserInput = decodeTimestamp(v)
			case 15:
				parseAnnotationsSubmsg(v, &cs)
			case 17:
				parseMetadataSubmsg(v, &cs)
			}
		default:
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return cs
			}
			b = b[m:]
		}
	}
	if cs.Title == "" {
		cs.Title = cs.Summary
	}
	return cs
}

func appendUniqueWorkspaceURI(cs *CascadeSummary, uri string) {
	if uri == "" {
		return
	}
	for _, existing := range cs.WorkspaceURIs {
		if existing == uri {
			return
		}
	}
	cs.WorkspaceURIs = append(cs.WorkspaceURIs, uri)
}

func parseWorkspaceSubmsg(raw []byte, cs *CascadeSummary) {
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.BytesType {
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				break
			}
			b = b[m:]
			if num == 1 && len(v) > 0 {
				appendUniqueWorkspaceURI(cs, string(v))
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
}

func parseAnnotationsSubmsg(raw []byte, cs *CascadeSummary) {
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		switch typ {
		case protowire.BytesType:
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return
			}
			b = b[m:]
			if num == 1 && len(v) > 0 {
				cs.Title = string(v)
			}
		case protowire.VarintType:
			v, m := protowire.ConsumeVarint(b)
			if m < 0 {
				return
			}
			b = b[m:]
			if num == 12 && v != 0 {
				cs.Pinned = true
			} else if num == 4 && v != 0 {
				cs.Archived = true
			}
		default:
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return
			}
			b = b[m:]
		}
	}
}

func parseMetadataSubmsg(raw []byte, cs *CascadeSummary) {
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.BytesType {
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return
			}
			b = b[m:]
			switch num {
			case 1:
				if len(cs.WorkspaceURIs) == 0 {
					parseWorkspaceSubmsg(v, cs)
				}
			case 6:
				if cs.UUID == "" {
					cs.UUID = string(v)
				}
			case 7:
				if len(cs.WorkspaceURIs) == 0 && len(v) > 0 {
					appendUniqueWorkspaceURI(cs, string(v))
				}
			case 18, 14:
				if cs.ProjectID == "" {
					cs.ProjectID = string(v)
				}
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return
			}
			b = b[m:]
		}
	}
}

// BuildTrajectoryMetadataBlob serializes trajectory_metadata_blob binary for a conversation DB.
func BuildTrajectoryMetadataBlob(convID, workspaceURI, projectID string) []byte {
	if workspaceURI == "" {
		workspaceURI = DefaultWorkspaceURI
	}
	if projectID == "" {
		projectID = DefaultProjectID
	}
	var ws, out []byte
	ws = appendBytesField(ws, 1, []byte(workspaceURI))
	ws = appendBytesField(ws, 2, []byte(workspaceURI))
	out = appendBytesField(out, 1, ws)
	out = appendBytesField(out, 6, []byte(convID))
	out = appendBytesField(out, 7, []byte(workspaceURI))
	out = appendBytesField(out, 18, []byte(projectID))
	return out
}

// BuildUnifiedStateSync encodes allSummaries into antigravityUnifiedStateSync while preserving non-trajectory topics.
func BuildUnifiedStateSync(allSummaries map[string][]byte, existingB64 string) string {
	var topicBytes []byte
	for uuid, bin := range allSummaries {
		if len(bin) < 10 {
			continue
		}
		var row, entry []byte
		row = appendBytesField(row, 1, []byte(base64.StdEncoding.EncodeToString(bin)))
		entry = appendBytesField(entry, 1, []byte(uuid))
		entry = appendBytesField(entry, 2, row)
		topicBytes = appendBytesField(topicBytes, 1, entry)
	}
	var trajTopic []byte
	trajTopic = appendBytesField(trajTopic, 1, []byte("trajectorySummaries"))
	trajTopic = appendBytesField(trajTopic, 2, topicBytes)

	var out []byte
	out = appendBytesField(out, 1, trajTopic)
	out = append(out, extractOtherUnifiedTopics(existingB64)...)
	return base64.StdEncoding.EncodeToString(out)
}

func extractOtherUnifiedTopics(existingB64 string) []byte {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(existingB64))
	if err != nil || len(raw) == 0 {
		return nil
	}
	var other []byte
	b := raw
	for len(b) > 0 {
		fieldStart := b
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		m := protowire.ConsumeFieldValue(num, typ, b)
		if m < 0 {
			break
		}
		valBytes := b[:m]
		fullLen := n + m
		b = b[m:]
		if num == 1 && typ == protowire.BytesType {
			if payload, pn := protowire.ConsumeBytes(valBytes); pn >= 0 && extractTopicKey(payload) != "trajectorySummaries" {
				other = append(other, fieldStart[:fullLen]...)
			}
		}
	}
	return other
}

func extractTopicKey(topicPayload []byte) string {
	b := topicPayload
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.BytesType {
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				break
			}
			b = b[m:]
			if num == 1 {
				return string(v)
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
	return ""
}

func parseFlexibleTime(raw string, fallback time.Time) time.Time {
	s := strings.TrimSpace(raw)
	if s == "" || strings.HasPrefix(s, "0001") {
		return fallback
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05.999999-07:00", "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return fallback
}
