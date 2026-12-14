package history

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/cloudsync"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	_ "modernc.org/sqlite"
)

// ConversationInfo describes one Antigravity conversation stored on disk.
type ConversationInfo struct {
	ID         string `json:"id"`
	Title      string `json:"title,omitempty"`
	HasDB      bool   `json:"hasDb"`
	HasPB      bool   `json:"hasPb,omitempty"`
	HasBrain   bool   `json:"hasBrain"`
	Pinned     bool   `json:"pinned,omitempty"`
	Archived   bool   `json:"archived,omitempty"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

// MergeStats summarizes one Merge or Migrate operation.
type MergeStats struct {
	MergedCount   int    `json:"mergedCount"`
	SkippedCount  int    `json:"skippedCount"`
	AnnotationSet int    `json:"annotationsSynced"`
	Message       string `json:"message"`
}

// ListConversations enumerates conversations under masterGemini (~/.gemini/antigravity when empty).
func ListConversations(masterGemini string) ([]ConversationInfo, error) {
	if strings.TrimSpace(masterGemini) == "" {
		masterGemini = filepath.Join(paths.HomeDir(), ".gemini", "antigravity")
	}
	convDir := filepath.Join(masterGemini, "conversations")
	brainDir := filepath.Join(masterGemini, "brain")
	annDir := filepath.Join(masterGemini, "annotations")

	byID := map[string]*ConversationInfo{}
	ensure := func(id string) *ConversationInfo {
		if c, ok := byID[id]; ok {
			return c
		}
		c := &ConversationInfo{ID: id}
		byID[id] = c
		return c
	}

	if ents, err := os.ReadDir(convDir); err == nil {
		for _, ent := range ents {
			if ent.IsDir() {
				continue
			}
			name := ent.Name()
			var id string
			isDB := strings.HasSuffix(name, ".db")
			isPB := strings.HasSuffix(name, ".pb")
			if isDB {
				id = strings.TrimSuffix(name, ".db")
			} else if isPB {
				id = strings.TrimSuffix(name, ".pb")
			} else {
				continue
			}
			if id == "" {
				continue
			}
			c := ensure(id)
			if isDB {
				c.HasDB = true
			}
			if isPB {
				c.HasPB = true
			}
			if info, iErr := ent.Info(); iErr == nil {
				c.SizeBytes += info.Size()
				mod := info.ModTime().UTC().Format(time.RFC3339)
				if c.ModifiedAt == "" || mod > c.ModifiedAt {
					c.ModifiedAt = mod
				}
			}
		}
	}
	if ents, err := os.ReadDir(brainDir); err == nil {
		for _, ent := range ents {
			if !ent.IsDir() || strings.HasPrefix(ent.Name(), ".") {
				continue
			}
			ensure(ent.Name()).HasBrain = true
		}
	}
	for id, c := range byID {
		if raw, err := os.ReadFile(filepath.Join(annDir, id+".json")); err == nil {
			var ann struct {
				Title    string `json:"title"`
				Pinned   bool   `json:"pinned"`
				Archived bool   `json:"archived"`
			}
			if json.Unmarshal(raw, &ann) == nil {
				c.Title = ann.Title
				c.Pinned = ann.Pinned
				c.Archived = ann.Archived
			}
		}
	}
	out := make([]ConversationInfo, 0, len(byID))
	for _, c := range byID {
		out = append(out, *c)
	}
	return out, nil
}

// SyncAnnotation atomically updates masterGemini/annotations/<convID>.json.
func SyncAnnotation(masterGemini, convID, title string, pinned, archived bool) error {
	if convID == "" || strings.ContainsAny(convID, "/\\") {
		return fmt.Errorf("invalid conversation ID %q", convID)
	}
	annPath := filepath.Join(masterGemini, "annotations", convID+".json")
	payload := map[string]any{}
	if raw, err := os.ReadFile(annPath); err == nil {
		_ = json.Unmarshal(raw, &payload)
	}
	if title != "" {
		payload["title"] = title
	}
	payload["pinned"] = pinned
	payload["archived"] = archived
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(annPath, append(data, '\n'), 0o600)
}

// Merge copies newer conversation SQLite DBs, brain folders, and annotations from sourceDir into masterDir.
func Merge(ctx context.Context, masterDir, sourceDir string, force bool) (MergeStats, error) {
	return MigrateSelected(ctx, sourceDir, masterDir, nil, force)
}

// MigrateSelected copies chosen conversation IDs (or all when ids is empty) from sourceGemini to targetGemini safely.
func MigrateSelected(ctx context.Context, sourceGemini, targetGemini string, ids []string, overwrite bool) (MergeStats, error) {
	if strings.TrimSpace(sourceGemini) == "" || strings.TrimSpace(targetGemini) == "" {
		return MergeStats{}, fmt.Errorf("both source and target directories are required")
	}
	_ = cloudsync.FlushWAL(ctx, filepath.Join(sourceGemini, "conversations"))

	wanted := map[string]bool{}
	for _, id := range ids {
		if s := strings.TrimSpace(id); s != "" && !strings.Contains(s, "..") {
			wanted[s] = true
		}
	}
	srcList, err := ListConversations(sourceGemini)
	if err != nil {
		return MergeStats{}, err
	}
	for _, sub := range []string{"conversations", "brain", "annotations"} {
		if err := os.MkdirAll(filepath.Join(targetGemini, sub), 0o700); err != nil {
			return MergeStats{}, err
		}
	}

	var stats MergeStats
	migratedSummaries := map[string][]byte{}
	for _, item := range srcList {
		if len(wanted) > 0 && !wanted[item.ID] {
			continue
		}
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		migratedConv := false
		skippedConv := false
		if item.HasDB {
			srcDB := filepath.Join(sourceGemini, "conversations", item.ID+".db")
			dstDB := filepath.Join(targetGemini, "conversations", item.ID+".db")
			if shouldCopyFile(srcDB, dstDB, overwrite) {
				if err := copySQLiteSafely(ctx, srcDB, dstDB); err != nil {
					return stats, err
				}
				migratedConv = true
			} else {
				skippedConv = true
			}
		}
		if item.HasPB {
			srcPB := filepath.Join(sourceGemini, "conversations", item.ID+".pb")
			dstPB := filepath.Join(targetGemini, "conversations", item.ID+".pb")
			if shouldCopyFile(srcPB, dstPB, overwrite) {
				raw, rErr := os.ReadFile(srcPB)
				if rErr != nil {
					return stats, rErr
				}
				if wErr := safefs.WriteFileAtomic(dstPB, raw, 0o600); wErr != nil {
					return stats, wErr
				}
				migratedConv = true
			} else if !item.HasDB {
				skippedConv = true
			}
		}
		if migratedConv {
			stats.MergedCount++
		} else if skippedConv {
			stats.SkippedCount++
		}
		srcBrain := filepath.Join(sourceGemini, "brain", item.ID)
		dstBrain := filepath.Join(targetGemini, "brain", item.ID)
		if info, sErr := os.Stat(srcBrain); sErr == nil && info.IsDir() {
			_ = copyDirNewerFiles(srcBrain, dstBrain, overwrite)
		}
		srcAnn := filepath.Join(sourceGemini, "annotations", item.ID+".json")
		dstAnn := filepath.Join(targetGemini, "annotations", item.ID+".json")
		if shouldCopyFile(srcAnn, dstAnn, overwrite) {
			if raw, rErr := os.ReadFile(srcAnn); rErr == nil && safefs.WriteFileAtomic(dstAnn, raw, 0o600) == nil {
				stats.AnnotationSet++
			}
		}
		if migratedConv || item.HasBrain {
			title := item.Title
			if title == "" {
				title = item.ID
			}
			migratedSummaries[item.ID] = BuildCascadeSummary(CascadeSummary{
				UUID:         item.ID,
				Title:        title,
				Summary:      title,
				LastModified: item.ModifiedAt,
				Pinned:       item.Pinned,
				Archived:     item.Archived,
			})
		}
	}
	if len(migratedSummaries) > 0 {
		_ = syncStateVSCDBForGeminiDir(ctx, targetGemini, migratedSummaries)
	}
	stats.Message = fmt.Sprintf("Synchronized %d conversation(s), skipped %d up-to-date", stats.MergedCount, stats.SkippedCount)
	return stats, nil
}

func shouldCopyFile(src, dst string, overwrite bool) bool {
	sInfo, sErr := os.Stat(src)
	if sErr != nil {
		return false
	}
	dInfo, dErr := os.Stat(dst)
	if dErr != nil {
		return true
	}
	if overwrite {
		return true
	}
	return sInfo.ModTime().After(dInfo.ModTime())
}

func copySQLiteSafely(ctx context.Context, src, dst string) error {
	// Quick SQLite integrity check before copying to destination atomically.
	db, err := sql.Open("sqlite", src+"?mode=ro&_pragma=busy_timeout(1500)")
	if err != nil {
		return fmt.Errorf("open sqlite %s: %w", filepath.Base(src), err)
	}
	var checkResult string
	qErr := db.QueryRowContext(ctx, "PRAGMA quick_check;").Scan(&checkResult)
	_ = db.Close()
	if qErr != nil {
		return fmt.Errorf("sqlite quick_check %s: %w", filepath.Base(src), qErr)
	}
	if !strings.EqualFold(strings.TrimSpace(checkResult), "ok") {
		return fmt.Errorf("sqlite quick_check %s failed: %s", filepath.Base(src), checkResult)
	}
	raw, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(dst, raw, 0o600)
}

func copyDirNewerFiles(srcDir, dstDir string, overwrite bool) error {
	return filepath.WalkDir(srcDir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, rErr := filepath.Rel(srcDir, p)
		if rErr != nil {
			return rErr
		}
		target := filepath.Join(dstDir, rel)
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if shouldCopyFile(p, target, overwrite) {
			raw, rErr := os.ReadFile(p)
			if rErr != nil {
				return rErr
			}
			return safefs.WriteFileAtomic(target, raw, 0o600)
		}
		return nil
	})
}
