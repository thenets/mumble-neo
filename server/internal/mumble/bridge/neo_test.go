package bridge_test

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"errors"
	"net/netip"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/mumble/bridge"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
)

// testNeo opens a bridge-side neo session to s through a pipe.
func testNeo(t *testing.T, s *neotest.Server, name string) (*bridge.NeoConn, []*pb.ServerMessage, error) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	dh, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	const authority = "classic.invalid:64738"
	srv, cli := transport.NewPipe(transport.PipeOptions{
		Remote:    netip.MustParseAddrPort("192.0.2.1:40000"),
		Authority: authority,
		Bridged:   true,
	})
	go s.Manager().ServeSession(srv)
	t.Cleanup(func() { _ = cli.CloseWithError(0, "") })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return bridge.DialNeo(ctx, cli, bridge.NeoOptions{
		Key: key, SPKI: spki, Authority: authority, Name: name,
		ClientName: "Mumble", ClientVersion: "1.5.735",
		E2eeKey: func(serverID []byte) (*pb.E2EeKey, error) {
			sig, err := identity.SignP1363(key, e2ee.KeyTranscript(serverID, spki, dh.PublicKey().Bytes()))
			return &pb.E2EeKey{DhPublic: dh.PublicKey().Bytes(), Signature: sig}, err
		},
	})
}

// A pipe session is admitted like any other: it gets the snapshot, and a
// browser peer sees it join.
func TestDialNeoThroughPipe(t *testing.T) {
	s := neotest.Start(t, neotest.Options{Memory: true})
	peer := s.Client(t, "alice")

	c, sync, err := testNeo(t, s, "zed")
	if err != nil {
		t.Fatal(err)
	}
	if c.Hello() == nil || len(c.Hello().ServerId) != 16 {
		t.Fatalf("ServerHello %v", c.Hello())
	}
	if sync[len(sync)-1].GetServerSync() == nil {
		t.Fatal("sync does not end with ServerSync")
	}
	if _, err := peer.WaitUser("zed", 5*time.Second); err != nil {
		t.Fatalf("peer never saw the bridged user: %v", err)
	}
	if _, err := c.Request(&pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{}}}); err != nil {
		t.Fatal(err)
	}
	for {
		sm, err := c.Read()
		if err != nil {
			t.Fatal(err)
		}
		if sm.GetPong() != nil {
			break
		}
	}
}

// A refused join surfaces as a RejectError.
func TestDialNeoRejected(t *testing.T) {
	s := neotest.Start(t, neotest.Options{Memory: true, Configure: func(c *config.Config) { c.ServerPassword = "secret" }})
	_, _, err := testNeo(t, s, "zed")
	var rj *bridge.RejectError
	if !errors.As(err, &rj) || rj.Reject.Reason != pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD {
		t.Fatalf("err = %v, want a RejectError", err)
	}
}
