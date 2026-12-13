package safefs

import (
	"os"
	"path/filepath"
	"testing"
)

func FuzzIsWithinDir(f *testing.F) {
	f.Add("/tmp/root", "/tmp/root/sub/file.txt")
	f.Add("/tmp/root", "/tmp/root/../etc/passwd")
	f.Add("/tmp/root", "relative/../../escape")
	f.Add("/tmp/root", "/tmp/root2/sibling")

	f.Fuzz(func(t *testing.T, base, target string) {
		res := IsWithinDir(base, target)
		if res && filepath.Clean(base) == "/" {
			return
		}
		_ = res
	})
}

func FuzzValidateSafeSymlinkTarget(f *testing.F) {
	f.Add("sub/link", "../ok")
	f.Add("sub/link", "/etc/passwd")
	f.Add("sub/link", "../../outside")
	f.Add("a/b/c", `..\b\file`)

	f.Fuzz(func(t *testing.T, relLink, target string) {
		root := t.TempDir()
		_ = os.MkdirAll(filepath.Join(root, "sub"), 0o755)
		linkPath := filepath.Join(root, filepath.FromSlash(relLink))
		err := ValidateSafeSymlinkTarget(root, linkPath, target)
		if err == nil && filepath.IsAbs(target) {
			t.Fatalf("accepted absolute symlink target %q", target)
		}
	})
}
