package history

import (
	"context"
	"database/sql"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"google.golang.org/protobuf/encoding/protowire"
)

// ExtractTrajectorySummaries decodes existing trajectorySummaries entries from a base64 antigravityUnifiedStateSync payload.
func ExtractTrajectorySummaries(existingB64 string) map[string][]byte {
	out := map[string][]byte{}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(existingB64))
	if err != nil || len(raw) == 0 {
		return out
	}
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if num == 1 && typ == protowire.BytesType {
			topicPayload, m := protowire.ConsumeBytes(b)
			if m < 0 {
				break
			}
			b = b[m:]
			if extractTopicKey(topicPayload) == "trajectorySummaries" {
				parseTrajectoryTopicPayload(topicPayload, out)
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
	return out
}

func parseTrajectoryTopicPayload(topicPayload []byte, out map[string][]byte) {
	b := topicPayload
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if num == 2 && typ == protowire.BytesType {
			topicBytes, m := protowire.ConsumeBytes(b)
			if m < 0 {
				break
			}
			b = b[m:]
			parseTrajectoryEntries(topicBytes, out)
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
}

func parseTrajectoryEntries(topicBytes []byte, out map[string][]byte) {
	b := topicBytes
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if num == 1 && typ == protowire.BytesType {
			entry, m := protowire.ConsumeBytes(b)
			if m < 0 {
				break
			}
			b = b[m:]
			uuid, rowBytes := parseOneTrajectoryEntry(entry)
			if uuid != "" && len(rowBytes) > 0 {
				out[uuid] = rowBytes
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

func parseOneTrajectoryEntry(entry []byte) (string, []byte) {
	var uuid string
	var rowB64 string
	b := entry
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
				uuid = string(v)
			} else if num == 2 {
				rb := v
				for len(rb) > 0 {
					rn, rt, rnLen := protowire.ConsumeTag(rb)
					if rnLen < 0 {
						break
					}
					rb = rb[rnLen:]
					if rn == 1 && rt == protowire.BytesType {
						rv, rm := protowire.ConsumeBytes(rb)
						if rm >= 0 {
							rowB64 = string(rv)
						}
						break
					}
					rm := protowire.ConsumeFieldValue(rn, rt, rb)
					if rm < 0 {
						break
					}
					rb = rb[rm:]
				}
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				break
			}
			b = b[m:]
		}
	}
	if uuid == "" || rowB64 == "" {
		return "", nil
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rowB64))
	if err != nil {
		return "", nil
	}
	return uuid, decoded
}

// UpdateStateVSCDB merges summary binaries into ItemTable['antigravityUnifiedStateSync'] inside a VS Code state.vscdb.
func UpdateStateVSCDB(ctx context.Context, dbPath string, summaries map[string][]byte) error {
	if len(summaries) == 0 || strings.TrimSpace(dbPath) == "" {
		return nil
	}
	db, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(2000)")
	if err != nil {
		return err
	}
	defer db.Close()

	var existingRaw string
	err = db.QueryRowContext(ctx, `SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync'`).Scan(&existingRaw)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("query state.vscdb ItemTable: %w", err)
	}
	merged := ExtractTrajectorySummaries(existingRaw)
	for k, v := range summaries {
		if len(v) >= 10 {
			merged[k] = v
		}
	}
	nextB64 := BuildUnifiedStateSync(merged, existingRaw)
	_, err = db.ExecContext(ctx, `INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('antigravityUnifiedStateSync', ?)`, nextB64)
	return err
}

func syncStateVSCDBForGeminiDir(ctx context.Context, targetGemini string, summaries map[string][]byte) error {
	if len(summaries) == 0 {
		return nil
	}
	profileRoot := filepath.Dir(filepath.Dir(filepath.Clean(targetGemini)))
	candidates := []string{
		filepath.Join(profileRoot, ".config", "Antigravity", "User", "globalStorage", "state.vscdb"),
		filepath.Join(profileRoot, ".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
		filepath.Join(profileRoot, "AppData", "Roaming", "Antigravity", "User", "globalStorage", "state.vscdb"),
		filepath.Join(profileRoot, "AppData", "Roaming", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
	}
	var lastErr error
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			if uErr := UpdateStateVSCDB(ctx, p, summaries); uErr != nil {
				lastErr = uErr
			}
		}
	}
	return lastErr
}
