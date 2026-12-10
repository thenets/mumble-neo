package bridge

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/ratelimit"
	"github.com/thenets/mumble-neo/server/internal/transport"
)

// The gateway is what a classic Mumble client connects to: a TLS listener
// for the control channel and one UDP socket for voice, on the same port
// (64738 by default, as murmur). Each TLS connection becomes a conn
// (conn.go), which runs a neo session for the classic user through an
// in-process pipe, translating both ways; the UDP socket (udp.go) is
// shared by every connection, as murmur's is.

// Defaults for Options.
const (
	// DefaultConnectRate and DefaultConnectBurst limit new TLS connections
	// per client IP, as the neo transport does for CONNECTs.
	DefaultConnectRate  = 2.0
	DefaultConnectBurst = 10
	// DefaultMaxUnauthenticated caps connections that have not finished
	// the handshake (TLS, Authenticate, the neo join).
	DefaultMaxUnauthenticated = 100
)

// ServerVersion is the Mumble version the gateway announces: a 1.5
// version, so that 1.5 clients use the protobuf UDP format; older clients
// keep the legacy format by their own version (mumblewire.FormatFor).
var ServerVersion = mumblewire.MakeVersion(1, 5, 735)

// IdentityStore maps classic certificates to neo identity keys
// (store.Store implements it).
type IdentityStore interface {
	ClassicIdentity(ctx context.Context, certHash string, fresh []byte) ([]byte, error)
}

// Options configures a Gateway.
type Options struct {
	// Handler serves the neo sessions (the session.Manager).
	Handler transport.Handler
	// Identities stores the neo keys of classic certificates.
	Identities IdentityStore
	// GetCertificate is the server's TCP certificate source (the one the
	// HTTPS listener uses: never the rotating QUIC certificate, which a
	// Mumble client would have to accept anew every few days).
	GetCertificate func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	// DefaultServerName fills in a missing SNI before GetCertificate (an
	// ACME source needs one; Mumble clients connecting to an IP send none).
	DefaultServerName string
	// Authority is what the neo sessions report as their :authority (and
	// sign in the handshake transcript).
	Authority string
	// Version is the server's version string (Mumble's "release").
	Version string

	// For server-browser pings: the user count, the user limit and the
	// neo max_bandwidth (converted with classicBandwidth).
	Users        func() int
	MaxUsers     uint32
	MaxBandwidth uint32
	// Limits, if set, gives the user limit and max_bandwidth in effect at
	// each ping instead of MaxUsers and MaxBandwidth (an admin may change
	// them while the server runs).
	Limits func() (maxUsers, maxBandwidth uint32)

	ConnectRate        float64
	ConnectBurst       int
	MaxUnauthenticated int

	Logger *slog.Logger
}

// Gateway serves classic Mumble clients.
type Gateway struct {
	opts    Options
	log     *slog.Logger
	tlsCfg  *tls.Config
	limiter *ratelimit.Keyed[netip.Addr]
	unauth  atomic.Int32
	udp     *udpServer

	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	ln     net.Listener
	conns  map[*conn]struct{}
	closed bool
	wg     sync.WaitGroup
}

// New makes a Gateway; Serve starts it.
func New(opts Options) *Gateway {
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.DiscardHandler)
	}
	if opts.ConnectRate <= 0 {
		opts.ConnectRate = DefaultConnectRate
	}
	if opts.ConnectBurst <= 0 {
		opts.ConnectBurst = DefaultConnectBurst
	}
	if opts.MaxUnauthenticated <= 0 {
		opts.MaxUnauthenticated = DefaultMaxUnauthenticated
	}
	if opts.Authority == "" {
		opts.Authority = "mumble-classic.invalid"
	}
	g := &Gateway{
		opts:    opts,
		log:     opts.Logger.With("component", "mumble-classic"),
		limiter: ratelimit.NewKeyed[netip.Addr](opts.ConnectRate, opts.ConnectBurst, time.Minute),
		conns:   map[*conn]struct{}{},
	}
	g.ctx, g.cancel = context.WithCancel(context.Background())
	getCert := opts.GetCertificate
	g.tlsCfg = &tls.Config{
		MinVersion: tls.VersionTLS12,
		// Mumble's identity is a client certificate, nearly always
		// self-signed: ask for one, verify nothing (the hash is the
		// identity, as in murmur), and admit clients without one as guests.
		ClientAuth: tls.RequestClientCert,
		GetCertificate: func(hi *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if hi.ServerName == "" && opts.DefaultServerName != "" {
				cp := *hi
				cp.ServerName = opts.DefaultServerName
				hi = &cp
			}
			return getCert(hi)
		},
	}
	return g
}

// Serve accepts classic connections on ln and voice on pc until Shutdown
// (or ln fails). It owns both and closes them.
func (g *Gateway) Serve(ln net.Listener, pc *net.UDPConn) error {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		ln.Close()
		pc.Close()
		return net.ErrClosed
	}
	g.ln = ln
	g.udp = newUDPServer(g, pc)
	g.mu.Unlock()

	// The first Normaliser in a process compiles libopus (about 0.15 s):
	// do it now rather than in the first classic speaker's first packet.
	go func() {
		if n, err := opusnorm.New(0); err == nil {
			n.Close()
		}
	}()

	g.wg.Go(g.udp.serve)
	defer pc.Close()
	for {
		nc, err := ln.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			if g.isClosed() || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		remote := addrPortOf(nc.RemoteAddr())
		if !g.limiter.Allow(remote.Addr(), time.Now()) {
			g.log.Debug("connection rate limited", "remote", remote)
			nc.Close()
			continue
		}
		if int(g.unauth.Add(1)) > g.opts.MaxUnauthenticated {
			g.unauth.Add(-1)
			g.log.Warn("too many classic connections in the handshake; refusing", "remote", remote)
			nc.Close()
			continue
		}
		g.wg.Go(func() { g.serveConn(nc, remote) })
	}
}

func (g *Gateway) isClosed() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.closed
}

// Shutdown stops accepting, disconnects every classic client (their neo
// sessions end with them) and waits for the connections' goroutines, or
// for ctx.
func (g *Gateway) Shutdown(ctx context.Context) error {
	g.mu.Lock()
	g.closed = true
	ln, udp := g.ln, g.udp
	conns := make([]*conn, 0, len(g.conns))
	for c := range g.conns {
		conns = append(conns, c)
	}
	g.mu.Unlock()
	g.cancel()
	if ln != nil {
		ln.Close()
	}
	if udp != nil {
		udp.pc.Close()
	}
	for _, c := range conns {
		c.close("server shutting down")
	}
	done := make(chan struct{})
	go func() { g.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// track adds a connection to the live set (false when shutting down).
func (g *Gateway) track(c *conn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false
	}
	g.conns[c] = struct{}{}
	return true
}

func (g *Gateway) untrack(c *conn) {
	g.mu.Lock()
	delete(g.conns, c)
	g.mu.Unlock()
}

// Connections is the number of classic connections (handshake included).
func (g *Gateway) Connections() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.conns)
}

func addrPortOf(a net.Addr) netip.AddrPort {
	var ap netip.AddrPort
	switch a := a.(type) {
	case *net.TCPAddr:
		ap = a.AddrPort()
	case *net.UDPAddr:
		ap = a.AddrPort()
	}
	return netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())
}
