package transport

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
)

// PipeOptions configures NewPipe.
type PipeOptions struct {
	// Remote is the address the session layer sees as the client's (the
	// classic Mumble client's own address, for bans and logs).
	Remote netip.AddrPort
	// Authority and Origin are what the session reports as the CONNECT's
	// :authority and Origin; the in-process client signs Authority in its
	// handshake transcript like any other.
	Authority string
	Origin    string
	// Bridged marks the session as a classic Mumble client served by the
	// server's bridge (Session.Bridged).
	Bridged bool
	// IdleTimeout and KeepAlive as in Options; both ends use them.
	IdleTimeout time.Duration
	KeepAlive   time.Duration
	Logger      *slog.Logger
}

// NewPipe connects an in-process client to the session layer without a
// network: two relaymux ends over an in-memory message channel. It returns
// the server's Session, to hand to a Handler, and the client's Mux, which
// speaks the relay protocol exactly as a WebSocket client would (open the
// control stream with its kind byte, then datagrams and streams). Closing
// either end ends both.
//
// The bridge for classic Mumble clients runs one per connection, so every
// rule the session layer applies to a browser applies to it too.
func NewPipe(opts PipeOptions) (*PipeSession, *relaymux.Mux) {
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.DiscardHandler)
	}
	a, b := newMemConnPair()
	cfg := relaymux.Config{IdleTimeout: opts.IdleTimeout, KeepAlive: opts.KeepAlive}
	cfg.Role = relaymux.Server
	srvMux := relaymux.New(a, cfg)
	cfg.Role = relaymux.Client
	cliMux := relaymux.New(b, cfg)
	rs := &relaySession{
		mux:         srvMux,
		kindTimeout: DefaultStreamKindTimeout,
		remote:      opts.Remote,
		authority:   opts.Authority,
		origin:      opts.Origin,
		log:         opts.Logger.With("remote", opts.Remote.String(), "transport", "pipe"),
		bidi:        make(chan acceptedBidi),
		uni:         make(chan acceptedUni),
	}
	go rs.demuxBidi()
	go rs.demuxUni()
	return &PipeSession{relaySession: rs, bridged: opts.Bridged}, cliMux
}

// PipeSession is the server end of NewPipe.
type PipeSession struct {
	*relaySession
	bridged bool
}

var _ Bridged = (*PipeSession)(nil)

// Bridged reports whether the session is a classic Mumble client served by
// the bridge.
func (p *PipeSession) Bridged() bool { return p.bridged }

// memConn is one end of an in-memory relaymux.Conn: messages are copied, so
// neither end can change what the other already holds.
type memConn struct {
	in, out chan []byte
	// done is closed when either end closes; shared by both.
	done *pipeDone
}

type pipeDone struct {
	once sync.Once
	ch   chan struct{}
}

func (d *pipeDone) close() { d.once.Do(func() { close(d.ch) }) }

var errPipeClosed = errors.New("transport: pipe closed")

// pipeDepth is how many messages may wait in each direction. relaymux has
// its own flow control for streams and drops old datagrams itself, so this
// only smooths bursts; a full queue blocks the writer like a slow socket.
const pipeDepth = 256

func newMemConnPair() (*memConn, *memConn) {
	ab, ba := make(chan []byte, pipeDepth), make(chan []byte, pipeDepth)
	d := &pipeDone{ch: make(chan struct{})}
	return &memConn{in: ba, out: ab, done: d}, &memConn{in: ab, out: ba, done: d}
}

var _ relaymux.Conn = (*memConn)(nil)

func (c *memConn) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	// Messages already queued are delivered before a close: the peer's
	// final CLOSE frame is among them.
	select {
	case m := <-c.in:
		return websocket.MessageBinary, m, nil
	default:
	}
	select {
	case m := <-c.in:
		return websocket.MessageBinary, m, nil
	case <-c.done.ch:
		select {
		case m := <-c.in:
			return websocket.MessageBinary, m, nil
		default:
		}
		return 0, nil, errPipeClosed
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}
}

func (c *memConn) Write(ctx context.Context, _ websocket.MessageType, p []byte) error {
	m := append([]byte(nil), p...)
	select {
	case <-c.done.ch:
		return errPipeClosed
	default:
	}
	select {
	case c.out <- m:
		return nil
	case <-c.done.ch:
		return errPipeClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *memConn) Close(websocket.StatusCode, string) error { c.done.close(); return nil }

func (c *memConn) CloseNow() error { c.done.close(); return nil }
