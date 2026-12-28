package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckServerBin(t *testing.T) {
	dir := t.TempDir()
	goBin := filepath.Join(dir, "mumble-neo")
	other := filepath.Join(dir, "other")
	for _, p := range []string{goBin, other} {
		if err := os.WriteFile(p, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(goBin, link); err != nil {
		t.Fatal(err)
	}

	for _, ok := range []string{goBin, link} {
		if err := checkServerBin(ok, goBin); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	if err := checkServerBin(other, goBin); err == nil || !strings.Contains(err.Error(), "not this tree's Go binary") {
		t.Errorf("another binary: got %v", err)
	}
	if err := checkServerBin(filepath.Join(dir, "missing"), goBin); err == nil {
		t.Error("a missing path must fail")
	}
	if err := checkServerBin(goBin, filepath.Join(dir, "no-go-binary")); err == nil {
		t.Error("an unfindable Go binary must fail, not pass")
	}
}
