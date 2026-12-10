// Package bridge serves classic Mumble clients by running, for each one, a
// neo client inside the server: the classic connection's messages and voice
// are translated into the neo protocol and sent over an in-process pipe
// (transport.NewPipe) to the ordinary session layer, which treats the
// session like any browser's, except that it is marked bridged.
//
// The bridge does the end-to-end encryption a neo client would do, on the
// classic user's behalf, so audio to and from a classic user is decrypted
// on the server (docs/e2ee.md section 1).
package bridge

import (
	"context"
	"crypto/ecdsa"
	"fmt"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// neoOptions is what the neo handshake needs from the classic side.
type neoOptions struct {
	Key  *ecdsa.PrivateKey
	SPKI []byte
	// Authority must equal the pipe's PipeOptions.Authority: it is signed in
	// the handshake transcript.
	Authority     string
	Name          string
	Password      string
	Tokens        []string
	ClientName    string
	ClientVersion string
	OS            string
	// E2eeKey builds Authenticate.e2ee_key once ServerHello has given the
	// server id the announcement binds.
	E2eeKey func(serverID []byte) (*pb.E2EeKey, error)
}

// neoConn is the bridge's neo session: the control stream and the pipe's
// datagrams.
type neoConn struct {
	mux  *relaymux.Mux
	ctrl *relaymux.Stream
	r    *wire.Reader

	wmu sync.Mutex
	req uint32

	hello *pb.ServerHello
}

// RejectError is a Reject from the neo server during the handshake.
type RejectError struct{ Reject *pb.Reject }

func (e *RejectError) Error() string {
	return fmt.Sprintf("bridge: rejected: %s %s", e.Reject.Reason, e.Reject.Message)
}

// dialNeo runs the neo handshake over mux and returns once ServerSync has
// arrived; sync holds every message before it (the snapshot), ServerSync
// last.
func dialNeo(ctx context.Context, mux *relaymux.Mux, o neoOptions) (c *neoConn, sync []*pb.ServerMessage, err error) {
	ctrl, err := mux.OpenStream()
	if err != nil {
		return nil, nil, err
	}
	c = &neoConn{mux: mux, ctrl: ctrl, r: wire.NewReader(ctrl)}
	if dl, ok := ctx.Deadline(); ok {
		_ = ctrl.SetDeadline(dl)
	}
	stop := context.AfterFunc(ctx, func() { _ = ctrl.SetDeadline(time.Now()) })
	defer stop()

	hello := &pb.ClientMessage{Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{
		ProtoMajor:      wire.ProtoMajor,
		ClientName:      o.ClientName,
		ClientVersion:   o.ClientVersion,
		Os:              o.OS,
		MaxDatagramSize: uint32(wire.MaxVoiceDatagram),
		Capabilities:    []string{wire.CapE2eeAudio},
	}}}
	first, err := wire.AppendFrame([]byte{byte(wire.StreamControl)}, hello)
	if err != nil {
		return nil, nil, err
	}
	if _, err := ctrl.Write(first); err != nil {
		return nil, nil, err
	}
	sm, err := c.readHandshake()
	if err != nil {
		return nil, nil, err
	}
	sh := sm.GetServerHello()
	if sh == nil {
		return nil, nil, fmt.Errorf("bridge: expected ServerHello, got %T", sm.GetMsg())
	}
	c.hello = sh
	sig, err := identity.SignP1363(o.Key, identity.Transcript(o.Authority, sh.Challenge, sh.ServerId))
	if err != nil {
		return nil, nil, err
	}
	ek, err := o.E2eeKey(sh.ServerId)
	if err != nil {
		return nil, nil, err
	}
	err = c.Send(&pb.ClientMessage{Msg: &pb.ClientMessage_Authenticate{Authenticate: &pb.Authenticate{
		KeyType:        pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256,
		PublicKeySpki:  o.SPKI,
		Signature:      sig,
		Username:       o.Name,
		ServerPassword: o.Password,
		Tokens:         o.Tokens,
		E2EeKey:        ek,
	}}})
	if err != nil {
		return nil, nil, err
	}
	for {
		sm, err := c.readHandshake()
		if err != nil {
			return nil, nil, err
		}
		sync = append(sync, sm)
		if sm.GetServerSync() != nil {
			break
		}
	}
	_ = ctrl.SetDeadline(time.Time{})
	return c, sync, nil
}

func (c *neoConn) readHandshake() (*pb.ServerMessage, error) {
	sm := &pb.ServerMessage{}
	if err := c.r.Read(sm); err != nil {
		return nil, err
	}
	if rj := sm.GetReject(); rj != nil {
		return nil, &RejectError{Reject: rj}
	}
	return sm, nil
}

// Read blocks for the next control message.
func (c *neoConn) Read() (*pb.ServerMessage, error) {
	sm := &pb.ServerMessage{}
	if err := c.r.Read(sm); err != nil {
		return nil, err
	}
	return sm, nil
}

// Send writes one control message as is.
func (c *neoConn) Send(m *pb.ClientMessage) error {
	b, err := wire.EncodeFrame(m)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_, err = c.ctrl.Write(b)
	return err
}

// Request sends m with a fresh request id and returns the id; the reply
// comes through Read like everything else.
func (c *neoConn) Request(m *pb.ClientMessage) (uint32, error) {
	m.Req = c.NextReq()
	return m.Req, c.Send(m)
}

// NextReq allocates a request id. The e2ee client draws its ids from here
// too (e2eeclient.Options.NewReq), so the bridge's own requests and the
// e2ee client's never collide and each Result finds its owner.
func (c *neoConn) NextReq() uint32 {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	c.req++
	if c.req == 0 {
		c.req = 1
	}
	return c.req
}

// SendDatagram sends one voice datagram (it never blocks).
func (c *neoConn) SendDatagram(b []byte) error { return c.mux.SendDatagram(b) }

// ReceiveDatagram blocks for the next voice datagram.
func (c *neoConn) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	return c.mux.ReceiveDatagram(ctx)
}

// AcceptUniStream blocks for the next server-opened uni stream (the voice
// fallback stream, kind 0x13, carries frames too large for a datagram).
func (c *neoConn) AcceptUniStream(ctx context.Context) (*relaymux.ReceiveStream, error) {
	return c.mux.AcceptUniStream(ctx)
}

// Close ends the neo session.
func (c *neoConn) Close() { _ = c.mux.CloseWithError(0, "") }

// Done is closed when the neo session ends.
func (c *neoConn) Done() <-chan struct{} { return c.mux.Context().Done() }
