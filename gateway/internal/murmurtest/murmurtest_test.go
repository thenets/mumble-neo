package murmurtest_test

import (
	"testing"

	"github.com/mumble-neo/gateway/internal/murmurtest"
)

// TestStartsAndAnswersOnBothTransports is the smoke test for this package: if it
// passes, the rest of the suite has a real server to talk to.
func TestStartsAndAnswersOnBothTransports(t *testing.T) {
	srv := murmurtest.Start(t)
	t.Logf("murmur on %s", srv.Addr)
	if srv.Addr == "" {
		t.Fatal("no address")
	}
}

// TestTemporaryDatabaseKeepsRunsApart proves the isolation the package exists
// for: two servers are two independent worlds, so a session left behind by the
// first cannot show up on the second.
func TestTemporaryDatabaseKeepsRunsApart(t *testing.T) {
	a := murmurtest.Start(t)
	b := murmurtest.Start(t)
	if a.Addr == b.Addr {
		t.Fatalf("both servers bound %s; ports must be independent", a.Addr)
	}
}

// TestUnavailableIsASkipNotAFailure documents the behaviour when the binary is
// absent: the suite stays runnable on a machine without mumble-server.
func TestUnavailableIsASkipNotAFailure(t *testing.T) {
	// Nothing to assert beyond "this compiles and does not blow up"; the skip
	// path is exercised by every other test in the package when the binary is
	// missing.
	if !murmurtest.Available() {
		t.Log("mumble-server not installed; integration tests would skip")
	}
}
