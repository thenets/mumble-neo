package bridge

import "github.com/thenets/mumble-neo/server/internal/pb"

// Exports for the external tests (package bridge_test), which use neotest:
// neotest runs app.Run, which imports this package, so tests in package
// bridge itself cannot import it.

type (
	NeoConn    = neoConn
	NeoOptions = neoOptions
)

var DialNeo = dialNeo

func (c *neoConn) Hello() *pb.ServerHello { return c.hello }
