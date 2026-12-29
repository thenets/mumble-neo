package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/neotest"
)

// TestServerBin: NEO_SERVER_BIN unset runs Go in-process; another executable
// is the binary to start; a missing path or a non-executable file fails.
func TestServerBin(t *testing.T) {
	dir := t.TempDir()
	other := filepath.Join(dir, "other")
	plain := filepath.Join(dir, "plain")
	if err := os.WriteFile(other, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(plain, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv(neotest.ServerBinEnv, "")
	if bin, err := neotest.ServerBin(); bin != "" || err != nil {
		t.Errorf("unset: %q %v", bin, err)
	}
	t.Setenv(neotest.ServerBinEnv, other)
	if bin, err := neotest.ServerBin(); bin != other || err != nil {
		t.Errorf("another binary: %q %v", bin, err)
	}
	for _, bad := range []string{filepath.Join(dir, "missing"), plain, dir} {
		t.Setenv(neotest.ServerBinEnv, bad)
		if bin, err := neotest.ServerBin(); err == nil || !strings.Contains(err.Error(), bad) {
			t.Errorf("%s: %q %v, want an error", bad, bin, err)
		}
	}
}
