// Package backups creates, inspects, restores, and cleans Pure-Go tar.gz snapshots of suite and chat data.
package backups

import (
	"archive/tar"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// BackupEntry describes one backup tarball discovered on disk.
type BackupEntry struct {
	Name      string `json:"name"`
	Category  string `json:"category"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	ModTime   string `json:"modTime"`
	modTimeGo time.Time
}

// RootDir returns the primary backups root (~/.config/antigravity/backups).
func RootDir() string {
	return filepath.Join(paths.ConfigDir(), "backups")
}

// LegacyRootDir returns ~/.antigravity-suite-backups.
func LegacyRootDir() string {
	return filepath.Join(paths.HomeDir(), ".antigravity-suite-backups")
}

// List recursively finds all .tar.gz / .tgz / .zip backups across RootDir and LegacyRootDir without failing on missing folders.
func List() ([]BackupEntry, error) {
	var out []BackupEntry
	seen := map[string]bool{}
	for _, root := range []string{RootDir(), LegacyRootDir()} {
		if _, err := os.Stat(root); err != nil {
			continue
		}
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err != nil || d == nil || d.IsDir() {
				return nil
			}
			low := strings.ToLower(d.Name())
			if !strings.HasSuffix(low, ".tar.gz") && !strings.HasSuffix(low, ".tgz") && !strings.HasSuffix(low, ".zip") {
				return nil
			}
			abs, _ := filepath.Abs(p)
			if seen[abs] {
				return nil
			}
			seen[abs] = true
			info, err := d.Info()
			if err != nil {
				return nil
			}
			rel, _ := filepath.Rel(root, p)
			cat := "general"
			if parts := strings.Split(filepath.ToSlash(rel), "/"); len(parts) > 1 && parts[0] != "" {
				cat = parts[0]
			}
			out = append(out, BackupEntry{
				Name:      d.Name(),
				Category:  cat,
				Path:      p,
				Size:      info.Size(),
				ModTime:   info.ModTime().Format("2006-01-02 15:04:05"),
				modTimeGo: info.ModTime(),
			})
			return nil
		})
	}
	slices.SortFunc(out, func(a, b BackupEntry) int {
		return b.modTimeGo.Compare(a.modTimeGo)
	})
	return out, nil
}

// CategorySpec describes what a backup category includes for transparent UI previews.
type CategorySpec struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Summary string   `json:"summary"`
	Paths   []string `json:"paths"`
}

// CategoryManifest returns the 5 backup categories with human summaries and exact paths.
func CategoryManifest() []CategorySpec {
	return []CategorySpec{
		{
			ID:      "all",
			Label:   "All Data (Full Snapshot)",
			Summary: "Chats/Brain + Accounts JSON + Proxy/Flags + IDE Settings + Gemini Config",
			Paths:   candidateSourcePaths("all"),
		},
		{
			ID:      "history",
			Label:   "Chat History Only",
			Summary: "Conversations, Brain artifacts & Annotations",
			Paths:   candidateSourcePaths("history"),
		},
		{
			ID:      "suite",
			Label:   "Suite Configs & Accounts",
			Summary: "Accounts JSON, proxy_config, experiments, rtl_config, paths.conf & skills",
			Paths:   candidateSourcePaths("suite"),
		},
		{
			ID:      "app",
			Label:   "App Profile Data",
			Summary: "Antigravity Electron app settings, state & local profile directory",
			Paths:   candidateSourcePaths("app"),
		},
		{
			ID:      "ide",
			Label:   "IDE Settings",
			Summary: "Antigravity IDE settings.json & keybindings.json",
			Paths:   candidateSourcePaths("ide"),
		},
	}
}

func candidateSourcePaths(category string) []string {
	home := paths.HomeDir()
	cfg := paths.ConfigDir()
	geminiAnti := filepath.Join(home, ".gemini", "antigravity")
	ideData := filepath.Join(home, ".config", "Antigravity IDE")
	appData := filepath.Join(home, ".config", "Antigravity")
	if runtime.GOOS == "windows" {
		if ad := os.Getenv("APPDATA"); ad != "" {
			ideData = filepath.Join(ad, "Antigravity IDE")
			appData = filepath.Join(ad, "Antigravity")
		}
	}

	switch strings.ToLower(strings.TrimSpace(category)) {
	case "history":
		return []string{
			filepath.Join(geminiAnti, "conversations"),
			filepath.Join(geminiAnti, "brain"),
			filepath.Join(geminiAnti, "annotations"),
		}
	case "app":
		return []string{appData}
	case "ide":
		return []string{filepath.Join(ideData, "User", "settings.json"), filepath.Join(ideData, "User", "keybindings.json")}
	case "suite":
		return []string{
			filepath.Join(cfg, "accounts"),
			filepath.Join(cfg, "proxy.json"),
			filepath.Join(cfg, "proxy_config.json"),
			filepath.Join(cfg, "experiments.json"),
			filepath.Join(cfg, "rtl_config.json"),
			filepath.Join(cfg, "paths.conf"),
			filepath.Join(home, ".gemini", "config"),
		}
	default: // "all"
		return []string{
			filepath.Join(geminiAnti, "conversations"),
			filepath.Join(geminiAnti, "brain"),
			filepath.Join(cfg, "accounts"),
			filepath.Join(cfg, "proxy.json"),
			filepath.Join(cfg, "proxy_config.json"),
			filepath.Join(cfg, "experiments.json"),
			filepath.Join(cfg, "rtl_config.json"),
			filepath.Join(ideData, "User", "settings.json"),
			filepath.Join(home, ".gemini", "config"),
		}
	}
}

func normalizeSafeCategory(category string) string {
	switch strings.ToLower(strings.TrimSpace(category)) {
	case "app", "ide", "history", "suite", "all":
		return strings.ToLower(strings.TrimSpace(category))
	default:
		return "all"
	}
}

func sanitizeLabel(lbl string) string {
	lbl = strings.TrimSpace(lbl)
	if lbl == "" {
		return "manual"
	}
	var b strings.Builder
	for _, r := range lbl {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "manual"
	}
	return b.String()
}

// Create builds a gzip tar backup archive under BackupsRoot/<category>/ in Pure Go.
func Create(category, label string) (BackupEntry, error) {
	cat := normalizeSafeCategory(category)
	lbl := sanitizeLabel(label)
	dir := filepath.Join(RootDir(), cat)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return BackupEntry{}, err
	}
	ts := time.Now().Format("20060102-150405")
	name := fmt.Sprintf("%s-%s-%s.tar.gz", cat, lbl, ts)
	dst := filepath.Join(dir, name)
	return CreateAtPath(cat, dst)
}

// CreateAtPath writes an archive for the given category to outPath.
func CreateAtPath(category, outPath string) (BackupEntry, error) {
	cat := normalizeSafeCategory(category)
	if outPath == "" {
		return Create(cat, "export")
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return BackupEntry{}, err
	}
	home := paths.HomeDir()
	tmp := fmt.Sprintf("%s.%d.%d.tmp", outPath, os.Getpid(), time.Now().UnixNano())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return BackupEntry{}, err
	}
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)

	filesAdded := 0
	srcs := candidateSourcePaths(cat)
	for _, src := range srcs {
		st, err := os.Stat(src)
		if err != nil {
			continue
		}
		if !st.IsDir() {
			if addFileToTar(tw, home, src, st) == nil {
				filesAdded++
			}
			continue
		}
		_ = filepath.WalkDir(src, func(p string, d os.DirEntry, wErr error) error {
			if wErr != nil || d == nil {
				return nil
			}
			lowName := strings.ToLower(d.Name())
			if d.IsDir() && (lowName == "cache" || lowName == "cacheddata" || lowName == "code cache" || lowName == "gpucache" || lowName == "backups") {
				return filepath.SkipDir
			}
			if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			if addFileToTar(tw, home, p, info) == nil {
				filesAdded++
			}
			return nil
		})
	}
	if err := tw.Close(); err != nil {
		_ = gw.Close()
		_ = f.Close()
		_ = os.Remove(tmp)
		return BackupEntry{}, err
	}
	if err := gw.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return BackupEntry{}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return BackupEntry{}, err
	}

	if filesAdded == 0 {
		_ = os.Remove(tmp)
		return BackupEntry{}, fmt.Errorf("no files matched category %q", cat)
	}
	if err := os.Rename(tmp, outPath); err != nil {
		_ = os.Remove(tmp)
		return BackupEntry{}, err
	}
	fi, _ := os.Stat(outPath)
	var sz int64
	if fi != nil {
		sz = fi.Size()
	}
	return BackupEntry{
		Name:     filepath.Base(outPath),
		Category: cat,
		Path:     outPath,
		Size:     sz,
		ModTime:  time.Now().Format("2006-01-02 15:04:05"),
	}, nil
}

func addFileToTar(tw *tar.Writer, homeRoot, absPath string, info os.FileInfo) error {
	rel, err := filepath.Rel(homeRoot, absPath)
	if err != nil || strings.HasPrefix(rel, "..") {
		cleanAbs := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(absPath)), "/")
		cleanAbs = strings.ReplaceAll(cleanAbs, ":", "")
		rel = filepath.Join("external", filepath.FromSlash(cleanAbs))
	}
	hdr, err := tar.FileInfoHeader(info, "")
	if err != nil {
		return err
	}
	hdr.Name = filepath.ToSlash(rel)
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	srcF, err := os.Open(absPath)
	if err != nil {
		return err
	}
	defer srcF.Close()
	_, err = io.Copy(tw, srcF)
	return err
}
