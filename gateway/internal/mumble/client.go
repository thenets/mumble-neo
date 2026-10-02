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
// 4-byte sequence prefix. Mumble 1.5 removed the old TCP audio tunnel
// (UDPTunnel), so speaking native UDP is mandatory, not optional.
package mumble

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"

	"net"
	"sync"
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
		cfg:       cfg,
		cc:        newControlConn(tlsConn),
		events:    make(chan Event, cfg.EventBuffer),
		done:      make(chan struct{}),
		channels:  map[uint32]Channel{},
		users:     map[uint32]User{},
		byName:    map[string]uint32{},
		serverVer: protocolVersion(),
		onAudio:   cfg.OnAudio,
	}

	if err := c.handshake(); err != nil {
		_ = raw.Close()
		return nil, err
	}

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
			c.self = User{
				Session: s.GetSession(),
				Name:    c.cfg.Username,
			}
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
			c.finish(err)
			return
		}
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
func (c *Client) pingLoop() {
	ticker := time.NewTicker(5 * time.Second)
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
		}
	}
}
