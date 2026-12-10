package transport_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/netip"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The pipe carries the control stream, datagrams and a server-opened uni
// stream both ways, and a close from the server reaches the client with its
// code.
func TestPipeCarriesASession(t *testing.T) {
	remote := netip.MustParseAddrPort("192.0.2.7:51000")
	srv, cli := transport.NewPipe(transport.PipeOptions{Remote: remote, Authority: "neo.test", Bridged: true})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if !srv.Bridged() || srv.RemoteAddr() != remote || srv.Authority() != "neo.test" {
		t.Fatalf("session reports bridged=%v remote=%v authority=%q", srv.Bridged(), srv.RemoteAddr(), srv.Authority())
	}

	ctl, err := cli.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	if err := wire.WriteStreamKind(ctl, wire.StreamControl); err != nil {
		t.Fatal(err)
	}
	if _, err := ctl.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	kind, sctl, err := srv.AcceptStream(ctx)
	if err != nil || kind != wire.StreamControl {
		t.Fatalf("accept: kind %v err %v", kind, err)
	}
	got := make([]byte, 5)
	if _, err := io.ReadFull(sctl, got); err != nil || string(got) != "hello" {
		t.Fatalf("control read %q %v", got, err)
	}
	if _, err := sctl.Write([]byte("welcome")); err != nil {
		t.Fatal(err)
	}
	got = make([]byte, 7)
	if _, err := io.ReadFull(ctl, got); err != nil || string(got) != "welcome" {
		t.Fatalf("control reply %q %v", got, err)
	}

	if err := cli.SendDatagram([]byte{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	d, err := srv.ReceiveDatagram(ctx)
	if err != nil || !bytes.Equal(d, []byte{1, 2, 3}) {
		t.Fatalf("datagram up %v %v", d, err)
	}
	if err := srv.SendDatagram([]byte{4, 5}); err != nil {
		t.Fatal(err)
	}
	d, err = cli.ReceiveDatagram(ctx)
	if err != nil || !bytes.Equal(d, []byte{4, 5}) {
		t.Fatalf("datagram down %v %v", d, err)
	}

	up, err := srv.OpenUniStream(wire.StreamVoiceDown)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := up.Write([]byte("v")); err != nil {
		t.Fatal(err)
	}
	rs, err := cli.AcceptUniStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got = make([]byte, 2)
	if _, err := io.ReadFull(rs, got); err != nil || got[0] != byte(wire.StreamVoiceDown) || got[1] != 'v' {
		t.Fatalf("uni stream %v %v", got, err)
	}

	_ = srv.CloseWithError(wire.CloseCode(203), "no control traffic")
	select {
	case <-cli.Context().Done():
	case <-ctx.Done():
		t.Fatal("client end did not see the close")
	}
	var se *webtransport.SessionError
	if !errors.As(cli.Err(), &se) || se.ErrorCode != 203 {
		t.Fatalf("client close error %v", cli.Err())
	}
}

// A client that goes away ends the server's session.
func TestPipeClientCloseEndsSession(t *testing.T) {
	srv, cli := transport.NewPipe(transport.PipeOptions{})
	_ = cli.CloseWithError(0, "")
	select {
	case <-srv.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("server session still open")
	}
}
