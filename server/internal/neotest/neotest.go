// Package neotest starts a complete in-process mumble-neo server for
// integration tests (the successor of gateway's gatewaytest): real QUIC on
// 127.0.0.1:0, a temporary data dir, a sqlite or memory store, and helpers
// to restart it on the same data and to put netimpair between it and a
// client.
//
// Wave 3 (integration agent) owns this package.
package neotest

import (
	"testing"

	"github.com/mumble-neo/server/internal/config"
)

// Options configures Start.
type Options struct {
	// Configure may adjust the config before start (defaults are test-sized).
	Configure func(*config.Config)
	// Memory uses memstore instead of sqlite.
	Memory bool
}

// Server is a running test server.
type Server struct {
	// URL is the WebTransport session URL (https://127.0.0.1:port/neo/v1).
	URL string
	// InfoURL is https://127.0.0.1:port/api/v1/info.
	InfoURL string
	// CertHashes pin the QUIC certificate (pass to neoclient).
	CertHashes [][32]byte
	// AdminToken is the bootstrap token.
	AdminToken string
}

// Start runs a server until the test ends.
func Start(t testing.TB, opts Options) *Server {
	t.Helper()
	t.Fatal("neotest.Start: unimplemented (Wave 3)")
	return nil
}

// Restart stops the server and starts it again on the same data directory.
func (s *Server) Restart(t testing.TB) { t.Fatal("neotest.Restart: unimplemented (Wave 3)") }
