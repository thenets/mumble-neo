// Package transport is the network edge: an HTTP/3 server that upgrades
// CONNECT requests on the session path (/neo/v1) to WebTransport sessions,
// checks the Origin and the per-IP connection rate before upgrading, reads
// the kind byte of every incoming stream and hands the result to a Handler
// as a Session. Non-WebTransport HTTP/3 requests go to Options.HTTP.
//
// The relay fallback (relay.go) serves the same Session over a WebSocket on
// the TCP listener (RelayPath, multiplexed by relaymux), for clients that
// cannot reach UDP; it shares the admission checks, counters and shutdown.
//
// Built on github.com/quic-go/quic-go v0.60.0 + webtransport-go v0.11.1, and
// github.com/coder/websocket for the relay. Idle timeout 30 s, keepalive
// 10 s, datagrams enabled.
//
// The interfaces live in this file; the implementation is server.go
// (WebTransport) and relay.go.
package transport

import (
	"context"
	"crypto/tls"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"time"

	"github.com/thenets/mumble-neo/server/internal/wire"
)

// SessionPath is the WebTransport endpoint.
const SessionPath = "/neo/v1"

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

// Session is one WebTransport session after the CONNECT was accepted, or a
// relay session after the WebSocket upgrade.
// Methods are safe for concurrent use (one goroutine may send datagrams while
// another reads the control stream).
type Session interface {
	// AcceptStream returns the next client-opened bidirectional stream and
	// its kind. Streams with a kind not valid for bidi (wire.StreamKind.
	// ClientBidi false) are reset by the transport and never returned.
	// The first one the session layer gets must be wire.StreamControl.
	AcceptStream(ctx context.Context) (wire.StreamKind, Stream, error)
	// AcceptUniStream returns the next client-opened unidirectional stream
	// and its kind (wire.StreamVoiceUp or wire.StreamVideoUp; others are
	// stopped).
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

// Bridged is implemented by sessions that the classic Mumble bridge creates
// in-process for a classic client (an in-memory Session). Such a session's
// end-to-end encryption is done by the server on the classic user's behalf,
// and the session layer publishes that as UserState.bridged. Network
// sessions do not implement it, so no client can claim it.
type Bridged interface {
	Session
	// Bridged reports whether the session is a classic Mumble client
	// connected through the server's bridge.
	Bridged() bool
}

// IsBridged reports whether s is a bridged classic Mumble session (see
// Bridged).
func IsBridged(s Session) bool {
	b, ok := s.(Bridged)
	return ok && b.Bridged()
}

// Kind is how a session reaches the server.
type Kind int

const (
	// KindUnknown: an in-memory session that is not the classic bridge (tests).
	KindUnknown Kind = iota
	// KindQUIC: WebTransport over QUIC.
	KindQUIC
	// KindRelay: the WebSocket relay.
	KindRelay
	// KindClassic: a classic Mumble client through the bridge (IsBridged).
	KindClassic
)

// KindOf reports how s reaches the server.
func KindOf(s Session) Kind {
	switch s.(type) {
	case *session:
		return KindQUIC
	case *relaySession:
		return KindRelay
	}
	if IsBridged(s) {
		return KindClassic
	}
	return KindUnknown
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
	// nil accepts only same-host origins (see OriginPolicy).
	CheckOrigin func(origin string, r *http.Request) bool
	// HTTP serves non-WebTransport HTTP/3 requests (the same handler as TCP).
	HTTP http.Handler
	// Handler receives accepted sessions.
	Handler Handler
	// ConnectRate / ConnectBurst limit CONNECTs (WebTransport and relay
	// together) per client IP: a token bucket refilled at ConnectRate per
	// second, holding ConnectBurst; an attempt with no token left gets 429.
	// The limit is always on: zero or negative means the default (2/s,
	// burst 10). To get it out of the way, as tests whose clients all dial
	// from 127.0.0.1 do, set both very high (neotest uses 1e6, 1e6).
	ConnectRate  float64
	ConnectBurst int
	// MaxUnauthenticated caps sessions that have not finished the handshake;
	// further CONNECTs get 503. The session layer reports completion with
	// Server.Authenticated.
	MaxUnauthenticated int
	// TrustedProxies are reverse proxies whose X-Forwarded-For names the
	// relay client's address (see Server.ClientAddr). Empty: the TCP peer
	// is the client.
	TrustedProxies []netip.Prefix
	// IdleTimeout (default 30 s) and KeepAlive (default 10 s), for QUIC and
	// the relay alike.
	IdleTimeout time.Duration
	KeepAlive   time.Duration
	// StreamKindTimeout bounds how long a new stream may take to deliver its
	// kind byte before it is reset (default 10 s).
	StreamKindTimeout time.Duration
	Logger            *slog.Logger
}
