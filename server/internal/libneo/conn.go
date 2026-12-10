package libneo

import (
	"context"
	"io"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
)

// conn is the session a connection runs over: a WebTransport session or the
// WebSocket relay. The relay reports errors with webtransport-go's types
// (relaymux), so everything above this file is the same for both.
type conn interface {
	OpenStreamSync(ctx context.Context) (biStream, error)
	OpenUniStreamSync(ctx context.Context) (sendStream, error)
	AcceptUniStream(ctx context.Context) (recvStream, error)
	SendDatagram(b []byte) error
	ReceiveDatagram(ctx context.Context) ([]byte, error)
	Context() context.Context
	CloseWithError(code webtransport.SessionErrorCode, msg string) error
	// Transport is which one this is.
	Transport() pb.SessionTransport
	// Authority is the host:port as dialled: what the handshake signs.
	Authority() string
}

type biStream interface {
	io.Reader
	io.Writer
	Close() error
	CancelRead(webtransport.StreamErrorCode)
	CancelWrite(webtransport.StreamErrorCode)
	SetDeadline(time.Time) error
	SetReadDeadline(time.Time) error
	SetWriteDeadline(time.Time) error
}

type sendStream interface {
	io.Writer
	Close() error
	CancelWrite(webtransport.StreamErrorCode)
	SetWriteDeadline(time.Time) error
}

type recvStream interface {
	io.Reader
	CancelRead(webtransport.StreamErrorCode)
	SetReadDeadline(time.Time) error
}

// --- WebTransport ------------------------------------------------------------

type quicConn struct {
	*webtransport.Session
	dialer    *webtransport.Dialer
	authority string
}

func (q *quicConn) OpenStreamSync(ctx context.Context) (biStream, error) {
	s, err := q.Session.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (q *quicConn) OpenUniStreamSync(ctx context.Context) (sendStream, error) {
	s, err := q.Session.OpenUniStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (q *quicConn) AcceptUniStream(ctx context.Context) (recvStream, error) {
	s, err := q.Session.AcceptUniStream(ctx)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (q *quicConn) CloseWithError(code webtransport.SessionErrorCode, msg string) error {
	err := q.Session.CloseWithError(code, msg)
	_ = q.dialer.Close()
	return err
}

func (q *quicConn) Transport() pb.SessionTransport { return pb.SessionTransport_SESSION_TRANSPORT_QUIC }
func (q *quicConn) Authority() string              { return q.authority }

// --- relay -------------------------------------------------------------------

type relayConn struct {
	m         *relaymux.Mux
	authority string
}

func (r *relayConn) OpenStreamSync(context.Context) (biStream, error) {
	s, err := r.m.OpenStream()
	if err != nil {
		return nil, err
	}
	return relayBidi{s}, nil
}

func (r *relayConn) OpenUniStreamSync(context.Context) (sendStream, error) {
	s, err := r.m.OpenUniStream()
	if err != nil {
		return nil, err
	}
	return relaySend{s}, nil
}

func (r *relayConn) AcceptUniStream(ctx context.Context) (recvStream, error) {
	s, err := r.m.AcceptUniStream(ctx)
	if err != nil {
		return nil, err
	}
	return relayRecv{s}, nil
}

func (r *relayConn) SendDatagram(b []byte) error { return r.m.SendDatagram(b) }

func (r *relayConn) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	return r.m.ReceiveDatagram(ctx)
}

func (r *relayConn) Context() context.Context { return r.m.Context() }

func (r *relayConn) CloseWithError(code webtransport.SessionErrorCode, msg string) error {
	return r.m.CloseWithError(uint32(code), msg)
}

func (r *relayConn) Transport() pb.SessionTransport {
	return pb.SessionTransport_SESSION_TRANSPORT_RELAY
}
func (r *relayConn) Authority() string { return r.authority }

type relayBidi struct{ *relaymux.Stream }

func (s relayBidi) CancelRead(c webtransport.StreamErrorCode)  { s.Stream.CancelRead(uint32(c)) }
func (s relayBidi) CancelWrite(c webtransport.StreamErrorCode) { s.Stream.CancelWrite(uint32(c)) }

type relaySend struct{ *relaymux.SendStream }

func (s relaySend) CancelWrite(c webtransport.StreamErrorCode) { s.SendStream.CancelWrite(uint32(c)) }

type relayRecv struct{ *relaymux.ReceiveStream }

func (s relayRecv) CancelRead(c webtransport.StreamErrorCode) { s.ReceiveStream.CancelRead(uint32(c)) }
