package integration

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// TestMain keeps this suite from claiming to test a server it does not run.
//
// Every test here starts the Go server in-process (neotest: app.Run from this
// source tree). It cannot start another implementation. So when
// NEO_SERVER_BIN, the one variable that names the server binary under test in
// every harness (scripts/rust-port/server-bin.sh), points at anything other
// than this tree's own Go binary, the suite fails at once, loudly, instead of
// passing on the Go server while the caller believes it tested the other one.
// A path that does not exist fails too.
func TestMain(m *testing.M) {
	if want := os.Getenv("NEO_SERVER_BIN"); want != "" {
		if err := checkServerBin(want, filepath.Join("..", "..", "bin", "mumble-neo")); err != nil {
			fmt.Fprintln(os.Stderr, "integration:", err)
			os.Exit(1)
		}
	}
	os.Exit(m.Run())
}

// checkServerBin reports an error unless want is an existing file that is the
// same file as goBin.
func checkServerBin(want, goBin string) error {
	w, err := filepath.EvalSymlinks(want)
	if err != nil {
		return fmt.Errorf("NEO_SERVER_BIN=%s: %v", want, err)
	}
	g, err := filepath.EvalSymlinks(goBin)
	if err != nil {
		return fmt.Errorf("NEO_SERVER_BIN=%s is set but this tree's Go binary %s cannot be found to compare it with (%v); this suite runs the Go server in-process and cannot test a binary", want, goBin, err)
	}
	wa, _ := filepath.Abs(w)
	ga, _ := filepath.Abs(g)
	if wa != ga {
		return fmt.Errorf("NEO_SERVER_BIN=%s is not this tree's Go binary (%s). This suite runs the Go server in-process (neotest) and cannot test another binary; unset NEO_SERVER_BIN to run it as Go, or use a suite that starts the binary (web/integration/run.sh)", want, ga)
	}
	return nil
}
