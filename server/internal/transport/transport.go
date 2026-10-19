// Package transport is the QUIC edge: an HTTP/3 server that upgrades
// CONNECT requests on the session path (/neo/v1) to WebTransport sessions,
// checks the Origin and the per-IP connection rate before upgrading, reads
// the kind byte of every incoming stream and hands the result to a Handler
// as a Session. Non-WebTransport HTTP/3 requests go to Options.HTTP.
//
// Built on github.com/quic-go/quic-go v0.60.0 + webtransport-go v0.11.1.
// QUIC idle timeout 30 s, keepalive 10 s, datagrams enabled.
//
// Wave 0 owns the interfaces in this file; Wave 1 (agent 3: transport/
// certs/ web/ cmd/) owns the implementation (server.go).
package transport

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"time"

	"github.com/mumble-neo/server/internal/wire"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
)

// SessionPath is the WebTransport endpoint.
const SessionPath = "/neo/v1"

// ErrUnimplemented is returned until Wave 1 lands.
var ErrUnimplemented = errors.New("transport: unimplemented (Wave 1)")

// StreamErrorCode is a WebTransport stream reset / stop-sending code.
type StreamErrorCode uint32

// Stream is a bidirectional stream whose kind byte has been consumed.
type Stream interface {
	io.Reader
	io.Writer
	// Close closes the send side (FIN).
	Close() error
	// CancelRead sends STOP_SENDING.
	CancelRead(code StreamErrorCode)
	// CancelWrite resets the send side.
	CancelWrite(code StreamErrorCode)
	SetDeadline(t time.Time) error
	SetReadDeadline(t time.Time) error
	SetWriteDeadline(t time.Time) error
}

// ReceiveStream is a client-opened unidirectional stream whose kind byte has
// been consumed.
type ReceiveStream interface {
	io.Reader
	CancelRead(code StreamErrorCode)
	SetReadDeadline(t time.Time) error
}

// SendStream is a server-opened unidirectional stream.
type SendStream interface {
	io.Writer
	Close() error
	CancelWrite(code StreamErrorCode)
	SetWriteDeadline(t time.Time) error
}

// Session is one WebTransport session after the CONNECT was accepted.
// Methods are safe for concurrent use (one goroutine may send datagrams while
// another reads the control stream).
type Session interface {
	// AcceptStream returns the next client-opened bidirectional stream and
	// its kind. Streams with a kind not valid for bidi (wire.StreamKind.
	// ClientBidi false) are reset by the transport and never returned.
	// The first one the session layer gets must be wire.StreamControl.
	AcceptStream(ctx context.Context) (wire.StreamKind, Stream, error)
	// AcceptUniStream returns the next client-opened unidirectional stream
	// and its kind (only wire.StreamVoiceUp is valid; others are stopped).
	AcceptUniStream(ctx context.Context) (wire.StreamKind, ReceiveStream, error)
	// OpenUniStream opens a server->client unidirectional stream and writes
	// kind as its first byte.
	OpenUniStream(kind wire.StreamKind) (SendStream, error)

	// SendDatagram sends one QUIC datagram; it never blocks. It fails if the
	// datagram is larger than the path allows or datagrams are unsupported.
	SendDatagram(b []byte) error
	// ReceiveDatagram blocks for the next datagram. The returned slice is
	// owned by the caller.
	ReceiveDatagram(ctx context.Context) ([]byte, error)

	// RemoteAddr is the client's address (unmapped IPv4 where applicable).
	RemoteAddr() netip.AddrPort
	// Authority is the CONNECT request's :authority (host[:port]) the client
	// dialled; it is part of the signed handshake transcript.
	Authority() string
	// Origin is the request's Origin header (already checked).
	Origin() string
	// RTT is QUIC's smoothed round-trip time, or 0 if unknown.
	RTT() time.Duration
	// Context is cancelled when the session ends.
	Context() context.Context
	// CloseWithError closes the session with an application code and
	// message (at most 1024 bytes).
	CloseWithError(code wire.CloseCode, msg string) error
}

// Handler serves accepted sessions. ServeSession runs on its own goroutine
// per session; the session is closed when it returns (if not already).
type Handler interface {
	ServeSession(s Session)
}

// HandlerFunc adapts a function to Handler.
type HandlerFunc func(s Session)

// ServeSession implements Handler.
func (f HandlerFunc) ServeSession(s Session) { f(s) }

// Options configures a Server.
type Options struct {
	// Addr is the UDP address to listen on (same host:port as the TCP listener).
	Addr string
	// TLSConfig supplies certificates (GetCertificate); NextProtos is set by
	// the transport.
	TLSConfig *tls.Config
	// CheckOrigin decides whether a CONNECT with this Origin is accepted;
	// nil accepts only same-host origins.
	CheckOrigin func(origin string, r *http.Request) bool
	// HTTP serves non-WebTransport HTTP/3 requests (the same handler as TCP).
	HTTP http.Handler
	// Handler receives accepted sessions.
	Handler Handler
	// ConnectRate / ConnectBurst limit CONNECTs per client IP (per second).
	ConnectRate  float64
	ConnectBurst int
	// MaxUnauthenticated caps sessions that have not finished the handshake;
	// further CONNECTs get 503. The session layer reports completion with
	// Server.Authenticated.
	MaxUnauthenticated int
	// IdleTimeout (default 30 s) and KeepAlive (default 10 s).
	IdleTimeout time.Duration
	KeepAlive   time.Duration
	Logger      *slog.Logger
}

// Server is the HTTP/3 + WebTransport listener.
type Server struct {
	opts Options
	quic *quic.Config
	wt   *webtransport.Server
}

// NewServer validates opts and returns a server that is not yet listening.
func NewServer(opts Options) (*Server, error) {
	return nil, ErrUnimplemented
}

// Serve accepts on conn until Close.
func (s *Server) Serve(conn net.PacketConn) error { return ErrUnimplemented }

// ListenAndServe listens on Options.Addr (UDP) and serves.
func (s *Server) ListenAndServe() error { return ErrUnimplemented }

// Addr is the bound UDP address (after Serve / ListenAndServe started).
func (s *Server) Addr() net.Addr { return nil }

// Authenticated tells the server a session finished its handshake, so it no
// longer counts against MaxUnauthenticated.
func (s *Server) Authenticated(sess Session) {}

// AltSvc is the Alt-Svc header value the TCP side should send (h3=":port").
func (s *Server) AltSvc() string { return "" }

// Close stops listening and closes every session.
func (s *Server) Close() error { return ErrUnimplemented }
