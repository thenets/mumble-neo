package integration

import (
	"fmt"
	"os"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/neotest"
)

// TestMain says which server the suite runs against, and fails at once on a
// NEO_SERVER_BIN that names nothing usable.
//
// NEO_SERVER_BIN, the one variable that names the server binary under test
// in every harness (scripts/rust-port/server-bin.sh), unset or naming this
// tree's own Go binary: every test starts the Go server in-process (neotest:
// app.Run from this source tree). Naming another binary (the Rust port):
// every test starts that binary as a child process instead
// (neotest/binary.go), and the few tests that need in-process Go internals
// skip, saying so.
func TestMain(m *testing.M) {
	bin, err := neotest.ServerBin()
	if err != nil {
		fmt.Fprintln(os.Stderr, "integration:", err)
		os.Exit(1)
	}
	if bin != "" {
		fmt.Fprintf(os.Stderr, "integration: testing the server binary %s\n", bin)
	}
	os.Exit(m.Run())
}
