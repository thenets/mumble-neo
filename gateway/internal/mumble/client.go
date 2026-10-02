// Package mumble implements the client half of the Mumble protocol: the TLS
// control channel and (from the voice phase) the encrypted UDP voice channel.
//
// It is deliberately not a general-purpose Mumble library. It implements the
// subset a voice gateway needs and nothing more, because every protocol detail
// that is unnecessary is one that can be wrong in a way that is expensive to
// debug against a live server.
//
// # Wire format
//
// The control channel is TLS over TCP, framed as
//
//	uint16 length | varint type | protobuf body
//
// where the type is a zero-based index into Mumble's message list rather than
// a protobuf field number. See types.go.
//
// Voice is UDP, one frame per datagram, framed as
//
//	byte type | protobuf MumbleUDP.Audio
//
// and every packet after the handshake is AES-128-OCB2 encrypted with a
// 4-byte sequence prefix. Native UDP is what it is for, but it is not the only
// way Mumble carries voice: the same plaintext frame travels inside a UDPTunnel
// control frame when the server has not heard UDP from the client, which is what
// a client does automatically when UDP is unavailable. This one does too, because
// in production UDP sometimes is not. See tunnel.go.
package mumble

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"

	"net"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// Client is a connected Mumble session.
//
// It is safe for concurrent use. The read loop owns event delivery; every other
// method is either a snapshot read or a serialised send.
type Client struct {
	cfg Config
	cc  *controlConn

	events     chan Event
	done       chan struct{}
	closeOnce  sync.Once // guards initiating shutdown
	finishOnce sync.Once // guards running the terminal sequence

	stateMu   sync.RWMutex
	self      User
	channels  map[uint32]Channel
	users     map[uint32]User
	byName    map[string]uint32
	serverVer uint64
	connected bool
	// rootPerms is the ACL mask from ServerSync; see Permissions for its limits.
	rootPerms uint64

	// voice is the UDP half, established after ServerSync. It is nil until then,
	// and every audio path checks it rather than consulting a second readiness
	// flag.
	voice Voice

	// crypt holds the UDP key material the server sent during authentication,
	// until the voice path consumes it.
	setupMu sync.Mutex
	crypt   cryptMaterial

	// onAudio receives inbound Opus frames. It runs on the UDP read loop, so it
	// must not block.
	onAudio func(AudioFrame)

	// onVoiceLost reports a server that has stopped sending. It runs on the
	// control keepalive goroutine and must not block.
	onVoiceLost func(error)

	// lastServerPing is when the server last sent us a control ping, in Unix
	// nanoseconds. Stamped at handshake rather than left zero, so "has not
	// arrived yet" is not read as "has not arrived in forever".
	lastServerPing atomic.Int64
	// serverSilent latches so the condition is reported once per session.
	serverSilent atomic.Bool

	// removed is set when the server removed our own session (UserRemove for
	// self), so the Disconnected that follows can say why.
	removed atomic.Pointer[RemovedError]
}

// Voice is the audio half of a Mumble session. Keeping it behind an interface
// means the control-channel code never has to know whether UDP is up, and lets
// tests substitute a fake.
type Voice interface {
	// SendAudio transmits one encoded Opus frame. target is normally 0 ("normal
	// talking"); other values address a registered VoiceTarget.
	SendAudio(target uint32, frame []byte, terminator bool) error
	// SetEnabled turns transmission on or off without dropping the UDP
	// association, so unmuting costs no re-handshake.
	SetEnabled(bool)
	// LocalAddr is the socket's local address, for diagnostics.
	LocalAddr() string
	// Stats reports packet counters and the measured round trip.
	Stats() (recv, sent uint64, rtt time.Duration)
	// Close releases the socket.
	Close() error
}

// Dial connects to a Mumble server and completes the handshake. It returns once
// the server has sent ServerSync; the channel tree and user list arrive
// immediately afterwards and are delivered on Events.
func Dial(ctx context.Context, cfg Config) (*Client, error) {
	cfg = cfg.withDefaults()

	raw, err := (&net.Dialer{Timeout: cfg.DialTimeout}).DialContext(ctx, "tcp", cfg.Address)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", cfg.Address, err)
	}

	tlsConn := tls.Client(raw, cfg.TLSConfig)
	// Bound the TLS handshake by the same deadline as the TCP connect.
	if deadline, ok := ctx.Deadline(); ok {
		_ = tlsConn.SetDeadline(deadline)
	} else {
		_ = tlsConn.SetDeadline(time.Now().Add(cfg.DialTimeout))
	}
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		_ = raw.Close()
		return nil, fmt.Errorf("tls handshake with %s: %w", cfg.Address, err)
	}
	// Clear the handshake deadline; the read loop manages its own timeouts.
	_ = tlsConn.SetDeadline(time.Time{})

	c := &Client{
		cfg:         cfg,
		cc:          newControlConn(tlsConn),
		events:      make(chan Event, cfg.EventBuffer),
		done:        make(chan struct{}),
		channels:    map[uint32]Channel{},
		users:       map[uint32]User{},
		byName:      map[string]uint32{},
		serverVer:   protocolVersion(),
		onAudio:     cfg.OnAudio,
		onVoiceLost: cfg.OnVoiceLost,
	}

	if err := c.handshake(); err != nil {
		_ = raw.Close()
		return nil, err
	}

	// Stamped before the keepalive starts: the server's first ping may be
	// seconds away, and treating that as silence would report a dead server on a
	// healthy one.
	c.lastServerPing.Store(time.Now().UnixNano())

	go c.readLoop()
	go c.pingLoop()

	// Voice comes up after the handshake. startVoice cannot fail the
	// connection: a server that refuses UDP still serves chat, and losing the
	// whole session over it would be worse than being degraded.
	go c.startVoice(context.WithoutCancel(ctx))

	return c, nil
}

// handshake performs the Version / Authenticate exchange and returns once
// ServerSync has been seen.
//
// Event ordering is safe here: murmur sends CryptSetup, then ServerSync, then
// the channel tree and user list (see Server.cpp, which comments that listeners
// must be sent *after* ServerSync because the client needs its own session ID
// first). So returning at ServerSync never strands the tree behind an unread
// channel.
func (c *Client) handshake() error {
	if err := c.cc.send(TypeVersion, &MumbleProto.Version{
		VersionV1: proto.Uint32(legacyProtocolVersion()),
		VersionV2: proto.Uint64(protocolVersion()),
		Release:   proto.String(Release),
		Os:        proto.String("Linux"),
		OsVersion: proto.String("mumble-neo"),
	}); err != nil {
		return fmt.Errorf("send version: %w", err)
	}

	if err := c.cc.send(TypeAuthenticate, &MumbleProto.Authenticate{
		Username:   proto.String(c.cfg.Username),
		Password:   proto.String(c.cfg.Password),
		Tokens:     c.cfg.Tokens,
		Opus:       proto.Bool(true),
		ClientType: proto.Int32(c.cfg.ClientType),
	}); err != nil {
		return fmt.Errorf("send authenticate: %w", err)
	}

	for {
		typ, body, err := c.cc.read()
		if err != nil {
			return fmt.Errorf("during handshake: %w", err)
		}

		switch typ {
		case TypeVersion:
			var v MumbleProto.Version
			if err := proto.Unmarshal(body, &v); err != nil {
				return fmt.Errorf("decode version: %w", err)
			}
			c.stateMu.Lock()
			// Older servers only populate the legacy field, so prefer v2 and fall
			// back rather than recording zero.
			c.serverVer = v.GetVersionV2()
			if c.serverVer == 0 && v.GetVersionV1() != 0 {
				c.serverVer = uint64(legacyToPacked(uint32(v.GetVersionV1())))
			}
			c.stateMu.Unlock()
			c.cfg.Log.Debug("server version",
				"version", v.GetVersionV2(),
				"release", v.GetRelease(),
				"os", v.GetOs())

		case TypeReject:
			var r MumbleProto.Reject
			if err := proto.Unmarshal(body, &r); err != nil {
				return fmt.Errorf("decode reject: %w", err)
			}
			return &RejectedError{
				Type:   RejectType(r.GetType()),
				Reason: r.GetReason(),
			}

		case TypeServerSync:
			var s MumbleProto.ServerSync
			if err := proto.Unmarshal(body, &s); err != nil {
				return fmt.Errorf("decode server sync: %w", err)
			}
			c.stateMu.Lock()
			// Murmur sends every user's UserState, ours included, *before*
			// ServerSync, so our own record may already exist and carry what
			// only the server knows: the registration id, the certificate
			// hash, and the name a registered user is actually presented
			// under (murmur substitutes the registered name). Overwriting it
			// with a fresh record here once made a registered user look
			// unregistered for the whole session.
			self, ok := c.users[s.GetSession()]
			if !ok {
				self = User{Session: s.GetSession()}
			}
			if self.Name == "" {
				self.Name = c.cfg.Username
			}
			c.self = self
			c.users[c.self.Session] = c.self
			c.connected = true
			c.rootPerms = s.GetPermissions()
			c.stateMu.Unlock()

			c.emit(Connected{
				Session:      s.GetSession(),
				MaxBandwidth: s.GetMaxBandwidth(),
				WelcomeText:  s.GetWelcomeText(),
				Permissions:  s.GetPermissions(),
			})
			c.cfg.Log.Info("connected to mumble server",
				"address", c.cfg.Address,
				"username", c.cfg.Username,
				"session", s.GetSession())
			return nil

		default:
			// CryptSetup and anything else arriving before ServerSync still
			// updates state; routing it through the same handler keeps one
			// decode path.
			if err := c.handle(typ, body); err != nil {
				return fmt.Errorf("during handshake: %w", err)
			}
		}
	}
}

// readLoop is the only reader. Every event it produces is delivered in order.
func (c *Client) readLoop() {
	defer c.finish(nil)

	for {
		typ, body, err := c.cc.read()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				// Our own Close tore the socket down; that is not a failure.
				err = nil
			} else {
				err = fmt.Errorf("control read: %w", err)
			}
			if r := c.removed.Load(); r != nil && err != nil {
				removed := *r
				removed.Err = err
				err = &removed
			}
			c.finish(err)
			return
		}
		// A trace of what the server sends, for the same reason as the UDP one:
		// the protocol file does not say whether the server's keepalive is
		// acknowledged, and liveness has to be based on what actually arrives.
		c.cfg.Log.Debug("control inbound", "type", typ, "bytes", len(body))
		if err := c.handle(typ, body); err != nil {
			c.cfg.Log.Warn("dropping control message", "type", typ, "error", err)
		}
	}
}

// finish runs the terminal sequence exactly once: it stops the producers,
// delivers Disconnected and closes the event channel.
//
// It is separate from Close's shutdown initiation on purpose. Sharing one
// sync.Once between "someone asked to disconnect" and "we are reporting the
// disconnect" deadlocks: Close consumes the Once, so finish never runs, done is
// never closed, and Close then blocks forever waiting on it.
func (c *Client) finish(err error) {
	c.finishOnce.Do(func() {
		// The voice channel is published under stateMu by startVoice, which runs
		// on its own goroutine, so it has to be read under the same lock here.
		// Reading it unguarded raced: the connection can finish while UDP is
		// still being negotiated.
		c.stateMu.RLock()
		voice := c.voice
		c.stateMu.RUnlock()
		if voice != nil {
			_ = voice.Close()
		}

		// Release any producer currently parked in emit before we contend for
		// the same channel ourselves.
		close(c.done)

		// Deliver the final event. The wait is bounded because the consumer may
		// have abandoned the stream; a Close that hangs forever is a much worse
		// failure than a missing terminal event, and consumers use range, which
		// exits cleanly either way.
		timer := time.NewTimer(terminalEventTimeout)
		defer timer.Stop()
		select {
		case c.events <- Disconnected{Err: err}:
		case <-timer.C:
			c.cfg.Log.Warn("dropping Disconnected event; consumer is not reading")
		}
		close(c.events)
	})
}

// emit delivers an event, blocking until the consumer takes it. Blocking is the
// right failure mode: a gateway that stops consuming cannot keep a Mumble
// session healthy, and dropping roster updates silently would be worse than
// applying backpressure. Close unblocks the loop via finish.
func (c *Client) emit(ev Event) {
	select {
	case c.events <- ev:
	case <-c.done:
	}
}

// Events returns the ordered stream of connection events. The channel is closed
// after the final Disconnected event.
func (c *Client) Events() <-chan Event { return c.events }

// Done is closed when the connection has ended.
func (c *Client) Done() <-chan struct{} { return c.done }

// Close ends the connection deliberately and returns once the terminal event
// has been dispatched. It is idempotent and safe to call concurrently with the
// connection dropping on its own.
func (c *Client) Close() error {
	c.closeOnce.Do(func() {
		_ = c.cc.conn.Close()
	})
	<-c.done
	return nil
}

// pingLoop keeps the control channel warm and reports TCP packet counters back
// to the server, which is how the client shows a RTT in stock Mumble.
// pingLoop keeps the control channel warm and notices when the server stops
// answering on it.
//
// The liveness half is not redundant with the TCP keepalive. A severed relay is
// not a closed socket: the proxy in the integration suite forwards nothing in
// either direction and leaves both connections intact, so neither socket notices
// anything. Without a check on traffic arriving, the session stays apparently
// healthy with no voice path at all.
// serverPingInterval is how often we ping, and how often the server pings us.
const serverPingInterval = 5 * time.Second

// serverSilenceTimeout is how long the server may go without sending anything
// before the session is declared dead.
//
// Five intervals: the server pings every five seconds, so this tolerates four
// consecutive losses. Being much more eager would turn ordinary loss into a
// spurious disconnect, and the whole point of the check is to avoid alarming
// someone during a bad moment on a link that is otherwise fine.
const serverSilenceTimeout = 5 * serverPingInterval

func (c *Client) pingLoop() {
	ticker := time.NewTicker(serverPingInterval)
	defer ticker.Stop()

	var sent pingStats
	for {
		select {
		case <-c.done:
			return
		case <-ticker.C:
			sent.timestamp = uint64(time.Now().UnixNano())
			if err := c.cc.send(TypePing, sent.message()); err != nil {
				c.cfg.Log.Debug("ping failed", "error", err)
				return
			}
			sent.tcp++
			c.checkServerLiveness()
		}
	}
}

// checkServerLiveness reports a server that has stopped sending, once.
//
// The signal is the server's own control-channel ping, which arrives every five
// seconds whether or not anyone is talking. That matters: an earlier version of
// this waited for a reply to an encrypted *UDP* ping, on the reasonable-sounding
// assumption that a server answers a ping. It does not. Murmur sends nothing back
// on the UDP voice path except relayed audio, so the check fired on every session
// that sat idle for longer than the timeout -- telling every user their voice was
// dead during a perfectly healthy conversation. The symptom was indistinguishable
// from the fault it was meant to detect, which is why it is worth stating here
// rather than only in the commit.
func (c *Client) checkServerLiveness() {
	silence := time.Since(time.Unix(0, c.lastServerPing.Load()))
	if silence < serverSilenceTimeout {
		return
	}
	if !c.serverSilent.CompareAndSwap(false, true) {
		return
	}
	err := fmt.Errorf("mumble server stopped sending for %s", silence.Round(time.Second))
	c.cfg.Log.Warn("server stopped responding", "silence", silence.Round(time.Second))
	if hook := c.cfg.OnVoiceLost; hook != nil {
		hook(err)
	}
}
