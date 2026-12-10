package backups

import (
	"archive/tar"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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
	sort.Slice(out, func(i, j int) bool {
		return out[i].modTimeGo.After(out[j].modTimeGo)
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
	if err := os.MkdirAll(dir, 0o755); err != nil {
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
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return BackupEntry{}, err
	}
	home := paths.HomeDir()
	tmp := outPath + ".tmp"
	f, err := os.Create(tmp)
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
	_ = tw.Close()
	_ = gw.Close()
	_ = f.Close()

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
		rel = filepath.Base(absPath)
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

// Restore safely restores files from a backup .tar.gz into the user's home directory (blocking path traversal).
func Restore(archivePath string) (int, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return 0, err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	home := filepath.Clean(paths.HomeDir())
	restored := 0

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return restored, err
		}
		if hdr.Typeflag == tar.TypeDir {
			continue
		}
		cleanRel := filepath.Clean(filepath.FromSlash(hdr.Name))
		if filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
			continue
		}
		dst := filepath.Join(home, cleanRel)
		if !strings.HasPrefix(dst, home+string(os.PathSeparator)) && dst != home {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return restored, err
		}
		outF, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode&0o777|0o600))
		if err != nil {
			return restored, err
		}
		_, copyErr := io.Copy(outF, io.LimitReader(tr, 256*1024*1024))
		_ = outF.Close()
		if copyErr != nil {
			return restored, copyErr
		}
		restored++
	}
	return restored, nil
}

// CleanCache removes temporary installer archives from /tmp/antigravity-cache and suite cache dir.
func CleanCache() (int, error) {
	cnt := 0
	for _, dir := range []string{"/tmp/antigravity-cache", paths.CacheDir()} {
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range ents {
			if e.IsDir() {
				continue
			}
			low := strings.ToLower(e.Name())
			if strings.HasSuffix(low, ".tar.gz") || strings.HasSuffix(low, ".zip") || strings.HasSuffix(low, ".exe") || strings.HasSuffix(low, ".tgz") {
				if os.Remove(filepath.Join(dir, e.Name())) == nil {
					cnt++
				}
			}
		}
	}
	return cnt, nil
}

// CleanData cleans scoped application/history/ide caches safely in Pure Go.
func CleanData(scope string) (int, error) {
	sc := strings.ToLower(strings.TrimSpace(scope))
	home := paths.HomeDir()
	var targets []string
	appCfg := filepath.Join(home, ".config", "Antigravity")
	ideCfg := filepath.Join(home, ".config", "Antigravity IDE")
	if runtime.GOOS == "windows" {
		if ad := os.Getenv("APPDATA"); ad != "" {
			appCfg = filepath.Join(ad, "Antigravity")
			ideCfg = filepath.Join(ad, "Antigravity IDE")
		}
	}
	switch sc {
	case "app":
		targets = []string{filepath.Join(appCfg, "Cache"), filepath.Join(appCfg, "CachedData"), filepath.Join(appCfg, "Code Cache")}
	case "ide":
		targets = []string{filepath.Join(ideCfg, "Cache"), filepath.Join(ideCfg, "CachedData"), filepath.Join(ideCfg, "Code Cache")}
	case "history":
		targets = []string{filepath.Join(home, ".gemini", "antigravity", "conversations")}
	case "all":
		targets = []string{
			filepath.Join(appCfg, "Cache"),
			filepath.Join(appCfg, "CachedData"),
			filepath.Join(ideCfg, "Cache"),
			filepath.Join(ideCfg, "CachedData"),
		}
	default:
		return 0, fmt.Errorf("unsupported clean scope %q (use app|ide|history|all)", scope)
	}
	removed := 0
	for _, t := range targets {
		if _, err := os.Stat(t); err == nil {
			if os.RemoveAll(t) == nil {
				removed++
			}
		}
	}
	return removed, nil
}
