package transport

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Defaults for Options.
const (
	DefaultIdleTimeout       = 30 * time.Second
	DefaultKeepAlive         = 10 * time.Second
	DefaultStreamKindTimeout = 10 * time.Second
	DefaultConnectRate       = 2.0
	DefaultConnectBurst      = 10
	DefaultMaxUnauth         = 100

	// connLinger is how long a QUIC connection whose last session ended is
	// kept open, so the close capsule reaches the peer before
	// CONNECTION_CLOSE and a page can reconnect on the same connection.
	connLinger = 3 * time.Second
	// shutdownFlush gives the close capsules sent at shutdown time to leave
	// before the connections are torn down.
	shutdownFlush = 150 * time.Millisecond
)

// ErrServerClosed is returned by Serve and ListenAndServe after Close.
var ErrServerClosed = http.ErrServerClosed

// shutdownCode closes every session when the server shuts down.
var shutdownCode = wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN)

// closer is a tracked session of either transport.
type closer interface {
	CloseWithError(code wire.CloseCode, msg string) error
}

type connKey struct{}

// Server is the HTTP/3 + WebTransport listener.
type Server struct {
	opts    Options
	log     *slog.Logger
	quic    *quic.Config
	wt      *webtransport.Server
	limiter *ipLimiter // never nil

	unauth atomic.Int64
	addr   atomic.Pointer[net.UDPAddr]
	closed atomic.Bool

	mu       sync.Mutex
	sessions map[closer]struct{} // WebTransport and relay sessions
	conns    map[*quic.Conn]int  // live sessions per QUIC connection
	handlers sync.WaitGroup
	// listeners are the QUIC listeners of running Serve calls; serving
	// counts those calls and the connections they hand to wt. Both are
	// only added to under mu while closed is false (see Serve).
	listeners map[*quic.EarlyListener]struct{}
	serving   sync.WaitGroup
}

// NewServer validates opts and returns a server that is not yet listening.
func NewServer(opts Options) (*Server, error) {
	if opts.Handler == nil {
		return nil, errors.New("transport: Options.Handler is required")
	}
	if opts.TLSConfig == nil || (opts.TLSConfig.GetCertificate == nil && len(opts.TLSConfig.Certificates) == 0 && opts.TLSConfig.GetConfigForClient == nil) {
		return nil, errors.New("transport: Options.TLSConfig must supply a certificate")
	}
	if opts.IdleTimeout <= 0 {
		opts.IdleTimeout = DefaultIdleTimeout
	}
	if opts.KeepAlive <= 0 {
		opts.KeepAlive = DefaultKeepAlive
	}
	if opts.StreamKindTimeout <= 0 {
		opts.StreamKindTimeout = DefaultStreamKindTimeout
	}
	if opts.ConnectRate <= 0 {
		opts.ConnectRate = DefaultConnectRate
	}
	if opts.ConnectBurst <= 0 {
		opts.ConnectBurst = DefaultConnectBurst
	}
	if opts.MaxUnauthenticated <= 0 {
		opts.MaxUnauthenticated = DefaultMaxUnauth
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.CheckOrigin == nil {
		opts.CheckOrigin = OriginPolicy(nil, false, nil)
	}
	s := &Server{
		opts:      opts,
		log:       opts.Logger.With("component", "transport"),
		sessions:  map[closer]struct{}{},
		conns:     map[*quic.Conn]int{},
		listeners: map[*quic.EarlyListener]struct{}{},
	}
	s.limiter = newIPLimiter(opts.ConnectRate, opts.ConnectBurst)
	s.quic = &quic.Config{
		MaxIdleTimeout:                   opts.IdleTimeout,
		KeepAlivePeriod:                  opts.KeepAlive,
		EnableDatagrams:                  true,
		EnableStreamResetPartialDelivery: true,
		HandshakeIdleTimeout:             10 * time.Second,
	}
	tlsConf := opts.TLSConfig.Clone()
	if tlsConf.MinVersion < tls.VersionTLS13 {
		tlsConf.MinVersion = tls.VersionTLS13
	}
	h3 := &http3.Server{
		TLSConfig:  http3.ConfigureTLSConfig(tlsConf), // NextProtos = [h3]
		QUICConfig: s.quic,
		Handler:    http.HandlerFunc(s.serveHTTP),
		ConnContext: func(ctx context.Context, c *quic.Conn) context.Context {
			return context.WithValue(ctx, connKey{}, c)
		},
		Logger: s.log,
	}
	s.wt = &webtransport.Server{
		H3: h3,
		// Origin is checked in serveHTTP, before the upgrade, so the refusal
		// is a proper 403.
		CheckOrigin: func(*http.Request) bool { return true },
	}
	webtransport.ConfigureHTTP3Server(h3)
	return s, nil
}

// Serve accepts on conn until Close.
//
// It runs the accept loop itself and hands each connection to
// wt.ServeQUICConn, instead of calling wt.Serve: webtransport.Server.Serve
// does refCount.Add(1) on a WaitGroup that Close Waits on, so a Shutdown
// that runs while Serve is still starting is a data race (and a misuse of
// sync.WaitGroup: an Add from zero concurrent with Wait). Here the start is
// ordered against Shutdown by mu: either Serve registers its listener
// before Shutdown takes mu, and Shutdown closes it, or Serve sees closed
// and returns.
func (s *Server) Serve(conn net.PacketConn) error {
	s.mu.Lock()
	if s.closed.Load() {
		s.mu.Unlock()
		return ErrServerClosed
	}
	// What webtransport.Server.Serve does: the HTTP/3 server's QUIC config
	// (datagrams and partial-delivery resets are already on) and TLS config.
	ln, err := quic.ListenEarly(conn, s.wt.H3.TLSConfig, s.quic.Clone())
	if err != nil {
		s.mu.Unlock()
		return err
	}
	s.listeners[ln] = struct{}{}
	s.serving.Add(1)
	s.mu.Unlock()
	defer s.serving.Done()
	defer func() {
		s.mu.Lock()
		delete(s.listeners, ln)
		s.mu.Unlock()
		_ = ln.Close()
	}()

	if ua, ok := conn.LocalAddr().(*net.UDPAddr); ok {
		s.addr.Store(ua)
	}
	for {
		qc, err := ln.Accept(context.Background())
		if err != nil {
			if s.closed.Load() {
				return ErrServerClosed
			}
			return err
		}
		// serving is above zero while this loop runs, so this Add may
		// overlap Shutdown's Wait.
		s.serving.Go(func() {
			if err := s.wt.ServeQUICConn(qc); err != nil && !errors.Is(err, http.ErrServerClosed) {
				s.log.Debug("serving QUIC connection", "remote", qc.RemoteAddr().String(), "err", err)
			}
		})
	}
}

// ListenAndServe listens on Options.Addr (UDP) and serves.
func (s *Server) ListenAndServe() error {
	addr := s.opts.Addr
	if addr == "" {
		addr = ":8443"
	}
	ua, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		return err
	}
	conn, err := net.ListenUDP("udp", ua)
	if err != nil {
		return err
	}
	defer conn.Close()
	return s.Serve(conn)
}

// Addr is the bound UDP address (after Serve / ListenAndServe started).
func (s *Server) Addr() net.Addr {
	if a := s.addr.Load(); a != nil {
		return a
	}
	return nil
}

// Authenticated tells the server a session finished its handshake, so it no
// longer counts against MaxUnauthenticated. Calling it more than once, or
// with a session from elsewhere, is harmless.
func (s *Server) Authenticated(sess Session) {
	switch ss := sess.(type) {
	case *session:
		if ss.srv == s {
			ss.releaseUnauth()
		}
	case *relaySession:
		if ss.srv == s {
			ss.releaseUnauth()
		}
	}
}

// Sessions is the number of live sessions (WebTransport and relay).
func (s *Server) Sessions() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.sessions)
}

// Unauthenticated is the number of sessions still in the handshake.
func (s *Server) Unauthenticated() int { return int(s.unauth.Load()) }

// AltSvc is the Alt-Svc header value the TCP side should send (h3=":port").
func (s *Server) AltSvc() string {
	port := ""
	if a := s.addr.Load(); a != nil {
		port = strconv.Itoa(a.Port)
	} else if _, p, err := net.SplitHostPort(s.opts.Addr); err == nil {
		port = p
	}
	if port == "" || port == "0" {
		return ""
	}
	return fmt.Sprintf(`h3=":%s"; ma=86400`, port)
}

// Close stops listening and closes every session (with code
// 200+REMOVE_REASON_SHUTDOWN), waiting up to 2 s for handlers to return.
func (s *Server) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return s.Shutdown(ctx)
}

// Shutdown closes every session with 200+REMOVE_REASON_SHUTDOWN, waits for
// the handlers to return (or ctx to end), then closes the listener and every
// QUIC connection.
func (s *Server) Shutdown(ctx context.Context) error {
	if !s.closed.CompareAndSwap(false, true) {
		return nil
	}
	s.mu.Lock()
	live := make([]closer, 0, len(s.sessions))
	for ss := range s.sessions {
		live = append(live, ss)
	}
	s.mu.Unlock()
	var wg sync.WaitGroup
	for _, ss := range live {
		wg.Go(func() {
			_ = ss.CloseWithError(shutdownCode, "server shutting down")
		})
	}
	done := make(chan struct{})
	go func() { wg.Wait(); s.handlers.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
	if len(live) > 0 {
		time.Sleep(shutdownFlush)
	}
	// wt.Close closes every connection while the listeners' sockets are
	// still open, so each CONNECTION_CLOSE leaves; a connection accepted
	// after it is refused by ServeQUICConn. Then the listeners close, which
	// ends every Serve loop. closed is already set, so no Serve can register
	// a listener after this snapshot.
	err := s.wt.Close()
	s.mu.Lock()
	lns := make([]*quic.EarlyListener, 0, len(s.listeners))
	for ln := range s.listeners {
		lns = append(lns, ln)
	}
	s.mu.Unlock()
	for _, ln := range lns {
		_ = ln.Close()
	}
	s.serving.Wait()
	return err
}

// serveHTTP is the HTTP/3 handler: CONNECT on SessionPath becomes a
// WebTransport session, everything else goes to Options.HTTP.
func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != SessionPath {
		if s.opts.HTTP != nil {
			s.opts.HTTP.ServeHTTP(w, r)
		} else {
			http.NotFound(w, r)
		}
		return
	}
	// :protocol is "webtransport-h3" (draft 15+, what Chrome sends now) or
	// the legacy "webtransport".
	if r.Method != http.MethodConnect || (r.Proto != "webtransport-h3" && r.Proto != "webtransport") {
		http.Error(w, "WebTransport only", http.StatusBadRequest)
		return
	}
	if s.closed.Load() {
		http.Error(w, "server shutting down", http.StatusServiceUnavailable)
		return
	}
	remote := parseRemote(r)
	origin := r.Header.Get("Origin")
	log := s.log.With("remote", remote.String(), "origin", origin)

	if !s.opts.CheckOrigin(origin, r) {
		log.Info("webtransport CONNECT refused: origin not allowed", "authority", r.Host)
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	if !s.limiter.allow(remote.Addr(), time.Now()) {
		log.Info("webtransport CONNECT refused: rate limited")
		http.Error(w, "too many connection attempts", http.StatusTooManyRequests)
		return
	}
	if !s.reserveUnauth() {
		log.Warn("webtransport CONNECT refused: too many unauthenticated sessions", "max", s.opts.MaxUnauthenticated)
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	wts, err := s.wt.Upgrade(w, r)
	if err != nil {
		s.unauth.Add(-1)
		log.Info("webtransport upgrade failed", "err", err)
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	qconn, _ := r.Context().Value(connKey{}).(*quic.Conn)
	if qconn != nil {
		if ap, ok := qconn.RemoteAddr().(*net.UDPAddr); ok {
			remote = netip.AddrPortFrom(ap.AddrPort().Addr().Unmap(), ap.AddrPort().Port())
		}
	}
	ss := newSession(s, wts, qconn, remote, r.Host, origin, log)
	if !s.track(ss, qconn) {
		ss.releaseUnauth()
		_ = wts.CloseWithError(webtransport.SessionErrorCode(shutdownCode), "server shutting down")
		return
	}
	log.Debug("webtransport session opened", "authority", r.Host)
	defer func() {
		if p := recover(); p != nil {
			log.Error("session handler panicked", "panic", p)
			_ = ss.CloseWithError(wire.CloseInternal, "internal error")
		}
		_ = ss.CloseWithError(wire.CloseNormal, "")
		ss.releaseUnauth()
		s.untrack(ss, qconn)
		log.Debug("webtransport session ended")
	}()
	go ss.demuxBidi()
	go ss.demuxUni()
	go ss.sendDatagrams()
	s.opts.Handler.ServeSession(ss)
}

func (s *Server) reserveUnauth() bool {
	for {
		n := s.unauth.Load()
		if n >= int64(s.opts.MaxUnauthenticated) {
			return false
		}
		if s.unauth.CompareAndSwap(n, n+1) {
			return true
		}
	}
}

// track registers a live session (qconn is nil for a relay session); it
// fails once the server is shutting down.
func (s *Server) track(ss closer, qconn *quic.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed.Load() {
		return false
	}
	s.handlers.Add(1)
	s.sessions[ss] = struct{}{}
	if qconn != nil {
		s.conns[qconn]++
	}
	return true
}

func (s *Server) untrack(ss closer, qconn *quic.Conn) {
	s.mu.Lock()
	delete(s.sessions, ss)
	idle := false
	if c := qconn; c != nil {
		s.conns[c]--
		if s.conns[c] <= 0 {
			delete(s.conns, c)
			idle = true
		}
	}
	s.mu.Unlock()
	s.handlers.Done()
	if idle {
		// The client normally closes the connection itself; if it does not,
		// do it after a grace period so the server's keepalives do not hold
		// an unused connection open forever.
		c := qconn
		time.AfterFunc(connLinger, func() {
			s.mu.Lock()
			_, busy := s.conns[c]
			s.mu.Unlock()
			if !busy {
				_ = c.CloseWithError(quic.ApplicationErrorCode(http3.ErrCodeNoError), "")
			}
		})
	}
}

// parseRemote reads the client address from the request (fallback when the
// QUIC connection is not in the context).
func parseRemote(r *http.Request) netip.AddrPort {
	ap, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return netip.AddrPort{}
	}
	return netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())
}
