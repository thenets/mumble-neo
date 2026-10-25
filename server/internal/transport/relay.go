package transport

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/mumble-neo/server/internal/transport/relaymux"
	"github.com/mumble-neo/server/internal/wire"
)

// The relay fallback: the same session protocol over a WebSocket on the TCP
// (HTTPS) listener, for clients that cannot reach the QUIC listener. It is
// mounted by the HTTP side (internal/web) at RelayPath, admits clients with
// the same checks and counters as the WebTransport CONNECT, and hands the
// same Handler a Session backed by relaymux. docs/protocol.md, "Relay
// (WebSocket fallback)", is the contract.
const (
	// RelayPath is the relay endpoint (GET with a WebSocket upgrade).
	RelayPath = "/neo/v1/ws"
	// RelaySubprotocol is the WebSocket subprotocol the client must offer.
	RelaySubprotocol = "neo.v1"
)

// RelayHandler serves RelayPath; mount it on the TCP HTTPS handler.
func (s *Server) RelayHandler() http.Handler { return http.HandlerFunc(s.serveRelay) }

func (s *Server) serveRelay(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !headerHasToken(r.Header, "Connection", "upgrade") ||
		!headerHasToken(r.Header, "Upgrade", "websocket") {
		http.Error(w, "WebSocket only", http.StatusBadRequest)
		return
	}
	if !headerHasToken(r.Header, "Sec-WebSocket-Protocol", RelaySubprotocol) {
		http.Error(w, "subprotocol "+RelaySubprotocol+" required", http.StatusBadRequest)
		return
	}
	if s.closed.Load() {
		http.Error(w, "server shutting down", http.StatusServiceUnavailable)
		return
	}
	remote := s.ClientAddr(r)
	if h := s.forwardedHost(r); h != "" {
		// The Origin check and the handshake authority are about the host
		// the browser dialled, which a Host-rewriting proxy only passes on
		// in X-Forwarded-Host.
		r = r.WithContext(r.Context())
		r.Host = h
	}
	origin := r.Header.Get("Origin")
	log := s.log.With("remote", remote.String(), "origin", origin, "transport", "relay")

	if !s.opts.CheckOrigin(origin, r) {
		log.Info("relay upgrade refused: origin not allowed", "authority", r.Host)
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	if s.limiter != nil && !s.limiter.allow(remote.Addr(), time.Now()) {
		log.Info("relay upgrade refused: rate limited")
		http.Error(w, "too many connection attempts", http.StatusTooManyRequests)
		return
	}
	if !s.reserveUnauth() {
		log.Warn("relay upgrade refused: too many unauthenticated sessions", "max", s.opts.MaxUnauthenticated)
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	ws, err := websocket.Accept(lowatWriter{w}, r, &websocket.AcceptOptions{
		Subprotocols: []string{RelaySubprotocol},
		// The Origin was checked above, by the same policy as WebTransport.
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		s.unauth.Add(-1)
		log.Info("relay upgrade failed", "err", err)
		return
	}
	ws.SetReadLimit(relaymux.MaxMessage)
	mux := relaymux.New(ws, relaymux.Config{
		Role:        relaymux.Server,
		IdleTimeout: s.opts.IdleTimeout,
		KeepAlive:   s.opts.KeepAlive,
	})
	rs := &relaySession{
		srv:         s,
		mux:         mux,
		kindTimeout: s.opts.StreamKindTimeout,
		remote:      remote,
		authority:   r.Host,
		origin:      origin,
		log:         log,
		bidi:        make(chan acceptedBidi),
		uni:         make(chan acceptedUni),
	}
	if !s.track(rs, nil) {
		rs.releaseUnauth()
		_ = mux.CloseWithError(uint32(shutdownCode), "server shutting down")
		return
	}
	log.Debug("relay session opened", "authority", r.Host)
	defer func() {
		if p := recover(); p != nil {
			log.Error("session handler panicked", "panic", p)
			_ = rs.CloseWithError(wire.CloseInternal, "internal error")
		}
		_ = rs.CloseWithError(wire.CloseNormal, "")
		rs.releaseUnauth()
		s.untrack(rs, nil)
		log.Debug("relay session ended")
	}()
	go rs.demuxBidi()
	go rs.demuxUni()
	s.opts.Handler.ServeSession(rs)
}

// ClientAddr is the address a relay request comes from: the TCP peer, or,
// when the peer is one of Options.TrustedProxies, the right-most address in
// X-Forwarded-For that is not a trusted proxy (the left-most if all are).
// A malformed X-Forwarded-For entry stops the walk at the last good hop.
func (s *Server) ClientAddr(r *http.Request) netip.AddrPort {
	peer := parseRemote(r)
	if !s.trusted(peer.Addr()) {
		return peer
	}
	var hops []string
	for _, v := range r.Header.Values("X-Forwarded-For") {
		hops = append(hops, strings.Split(v, ",")...)
	}
	client := peer
	for i := len(hops) - 1; i >= 0; i-- {
		a, ok := parseHop(hops[i])
		if !ok {
			break
		}
		client = netip.AddrPortFrom(a, 0)
		if !s.trusted(a) {
			break
		}
	}
	return client
}

// forwardedHost is the host the client dialled as a trusted proxy reports
// it in X-Forwarded-Host (the right-most entry: the one the proxy that
// connected to us added), or "" when the peer is not a trusted proxy or sent
// none. Caddy, for one, sends an https:// upstream the upstream's own
// address as Host by default and the client's Host only in this header.
func (s *Server) forwardedHost(r *http.Request) string {
	if !s.trusted(parseRemote(r).Addr()) {
		return ""
	}
	vals := r.Header.Values("X-Forwarded-Host")
	if len(vals) == 0 {
		return ""
	}
	hops := strings.Split(vals[len(vals)-1], ",")
	return strings.TrimSpace(hops[len(hops)-1])
}

func (s *Server) trusted(a netip.Addr) bool {
	for _, p := range s.opts.TrustedProxies {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// parseHop reads one X-Forwarded-For entry: an IP, tolerating a port
// ("1.2.3.4:5", "[::1]:5") as some proxies append one.
func parseHop(h string) (netip.Addr, bool) {
	h = strings.TrimSpace(h)
	if a, err := netip.ParseAddr(h); err == nil {
		return a.Unmap(), true
	}
	if ap, err := netip.ParseAddrPort(h); err == nil {
		return ap.Addr().Unmap(), true
	}
	return netip.Addr{}, false
}

// ParseTrustedProxies parses the -trusted-proxies list: CIDRs or single
// addresses.
func ParseTrustedProxies(list []string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, v := range list {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		if p, err := netip.ParsePrefix(v); err == nil {
			out = append(out, p.Masked())
			continue
		}
		a, err := netip.ParseAddr(v)
		if err != nil {
			return nil, errors.New("not an IP address or CIDR: " + v)
		}
		a = a.Unmap()
		out = append(out, netip.PrefixFrom(a, a.BitLen()))
	}
	return out, nil
}

func headerHasToken(h http.Header, key, token string) bool {
	for _, v := range h.Values(key) {
		for _, t := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}

// relaySession is a Session over relaymux.
type relaySession struct {
	srv *Server // nil for a pipe (pipe.go)
	mux *relaymux.Mux
	// kindTimeout bounds how long a new stream may take to deliver its
	// kind byte (Options.StreamKindTimeout).
	kindTimeout time.Duration
	remote      netip.AddrPort
	authority   string
	origin      string
	log         *slog.Logger

	bidi chan acceptedBidi
	uni  chan acceptedUni

	released  atomic.Bool
	closeOnce sync.Once
}

var _ Session = (*relaySession)(nil)

func (s *relaySession) releaseUnauth() {
	if s.released.CompareAndSwap(false, true) && s.srv != nil {
		s.srv.unauth.Add(-1)
	}
}

// demuxBidi is session.demuxBidi for the relay: the first stream must be
// the control stream, a second one is a protocol error, other kinds are
// delivered or reset.
func (s *relaySession) demuxBidi() {
	ctx := s.mux.Context()
	first := true
	for {
		str, err := s.mux.AcceptStream(ctx)
		if err != nil {
			return
		}
		if first {
			first = false
			kind, ok := s.readKind(str)
			if !ok {
				_ = s.CloseWithError(wire.CloseProtocolError, "control stream did not start")
				return
			}
			if kind != wire.StreamControl {
				_ = s.CloseWithError(wire.CloseProtocolError, "first stream must be the control stream")
				return
			}
			s.deliverBidi(kind, str)
			continue
		}
		go func() {
			kind, ok := s.readKind(str)
			switch {
			case !ok:
				return
			case kind == wire.StreamControl:
				_ = s.CloseWithError(wire.CloseProtocolError, "second control stream")
			case !kind.ClientBidi():
				relayResetBidi(str, StreamCodeBadKind)
			default:
				s.deliverBidi(kind, str)
			}
		}()
	}
}

func (s *relaySession) deliverBidi(kind wire.StreamKind, str *relaymux.Stream) {
	select {
	case s.bidi <- acceptedBidi{kind, relayBidi{str}}:
	case <-s.mux.Context().Done():
		relayResetBidi(str, StreamCodeRefused)
	}
}

func (s *relaySession) demuxUni() {
	ctx := s.mux.Context()
	for {
		str, err := s.mux.AcceptUniStream(ctx)
		if err != nil {
			return
		}
		go func() {
			_ = str.SetReadDeadline(time.Now().Add(s.kindTimeout))
			var b [1]byte
			if _, err := io.ReadFull(str, b[:]); err != nil {
				str.CancelRead(uint32(StreamCodeKindTimeout))
				return
			}
			_ = str.SetReadDeadline(time.Time{})
			kind := wire.StreamKind(b[0])
			if !kind.ClientUni() {
				str.CancelRead(uint32(StreamCodeBadKind))
				return
			}
			select {
			case s.uni <- acceptedUni{kind, relayRecv{str}}:
			case <-ctx.Done():
				str.CancelRead(uint32(StreamCodeRefused))
			}
		}()
	}
}

func (s *relaySession) readKind(str *relaymux.Stream) (wire.StreamKind, bool) {
	_ = str.SetReadDeadline(time.Now().Add(s.kindTimeout))
	var b [1]byte
	if _, err := io.ReadFull(str, b[:]); err != nil {
		relayResetBidi(str, StreamCodeKindTimeout)
		return 0, false
	}
	_ = str.SetReadDeadline(time.Time{})
	return wire.StreamKind(b[0]), true
}

func relayResetBidi(str *relaymux.Stream, code StreamErrorCode) {
	str.CancelRead(uint32(code))
	str.CancelWrite(uint32(code))
}

// AcceptStream implements Session.
func (s *relaySession) AcceptStream(ctx context.Context) (wire.StreamKind, Stream, error) {
	select {
	case a := <-s.bidi:
		return a.kind, a.str, nil
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-s.mux.Context().Done():
		return 0, nil, s.endErr()
	}
}

// AcceptUniStream implements Session.
func (s *relaySession) AcceptUniStream(ctx context.Context) (wire.StreamKind, ReceiveStream, error) {
	select {
	case a := <-s.uni:
		return a.kind, a.str, nil
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-s.mux.Context().Done():
		return 0, nil, s.endErr()
	}
}

// OpenUniStream implements Session.
func (s *relaySession) OpenUniStream(kind wire.StreamKind) (SendStream, error) {
	str, err := s.mux.OpenUniStream()
	if err != nil {
		return nil, err
	}
	if err := wire.WriteStreamKind(str, kind); err != nil {
		str.CancelWrite(uint32(StreamCodeRefused))
		return nil, err
	}
	return relaySend{str}, nil
}

// SendDatagram implements Session: like QUIC's, it queues and never blocks
// (a backed-up relay drops its oldest datagrams instead); the relay's
// datagram limit is relaymux.MaxDatagramSize.
func (s *relaySession) SendDatagram(b []byte) error {
	err := s.mux.SendDatagram(b)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, relaymux.ErrDatagramTooLarge):
		return ErrDatagramTooLarge
	}
	return ErrSessionClosed
}

// ReceiveDatagram implements Session.
func (s *relaySession) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	b, err := s.mux.ReceiveDatagram(ctx)
	if err != nil && ctx.Err() == nil {
		return nil, s.endErr()
	}
	return b, err
}

// RemoteAddr implements Session.
func (s *relaySession) RemoteAddr() netip.AddrPort { return s.remote }

// Authority implements Session: the upgrade request's Host.
func (s *relaySession) Authority() string { return s.authority }

// Origin implements Session.
func (s *relaySession) Origin() string { return s.origin }

// RTT implements Session: the smoothed PING round trip.
func (s *relaySession) RTT() time.Duration { return s.mux.RTT() }

// Context implements Session.
func (s *relaySession) Context() context.Context { return s.mux.Context() }

// CloseWithError implements Session. Only the first call sends a code.
func (s *relaySession) CloseWithError(code wire.CloseCode, msg string) error {
	s.closeOnce.Do(func() {
		if code != wire.CloseNormal {
			s.log.Debug("closing relay session", "code", code.String(), "msg", msg)
		}
		_ = s.mux.CloseWithError(uint32(code), msg)
	})
	return nil
}

// endErr mirrors session.endErr: the *webtransport.SessionError when the
// session was closed with a code, otherwise the mux's end error (a
// *quic.IdleTimeoutError, relaymux.ErrConnectionLost) or ErrSessionClosed.
func (s *relaySession) endErr() error {
	if err := s.mux.Err(); err != nil {
		return err
	}
	return ErrSessionClosed
}

// Stream adapters: relaymux takes plain uint32 codes.

type relayBidi struct{ *relaymux.Stream }

func (b relayBidi) CancelRead(c StreamErrorCode)  { b.Stream.CancelRead(uint32(c)) }
func (b relayBidi) CancelWrite(c StreamErrorCode) { b.Stream.CancelWrite(uint32(c)) }

type relayRecv struct{ *relaymux.ReceiveStream }

func (r relayRecv) CancelRead(c StreamErrorCode) { r.ReceiveStream.CancelRead(uint32(c)) }

type relaySend struct{ *relaymux.SendStream }

func (w relaySend) CancelWrite(c StreamErrorCode) { w.SendStream.CancelWrite(uint32(c)) }

// lowatWriter hands websocket.Accept the hijacked connection with
// TCP_NOTSENT_LOWAT set (relaymux.SetNotSentLowat), so stream data does not
// pile up in the kernel ahead of voice.
type lowatWriter struct{ http.ResponseWriter }

func (w lowatWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, brw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		relaymux.SetNotSentLowat(c)
	}
	return c, brw, err
}

func (w lowatWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
