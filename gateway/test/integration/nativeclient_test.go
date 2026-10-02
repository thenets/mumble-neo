package integration

// nativeClient is a Mumble client written independently of internal/mumble, so
// that the interop tests can put something other than the gateway's own
// implementation at one end of the path. See nativewire_test.go for why that
// matters; this file is the client on top of it.
//
// It is deliberately narrow. It speaks the parts of the protocol a desktop
// client needs to be a listener and a talker, records the roster the way a
// desktop client reads UserState, asks UserStats for what the server thinks of
// another client, and models the two gates AudioOutputSpeech applies before it
// plays anything:
//
//   - a packet whose sample count is not a multiple of the 10 ms frame is
//     dropped outright, and
//   - the jitter buffer is keyed on frame_number, so a counter that does not
//     advance in step with the audio makes the receiver run dry, and one that
//     stops advancing makes it overrun. In both cases the output goes quiet while
//     packets keep arriving.
//
// Those two gates are the difference between "bytes arrived" and "a Mumble client
// plays sound", which is the whole difference between the local test suites and a
// production report.

import (
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/opusprobe"
)

// nativeUser is a roster entry as a native client would read it from UserState.
//
// Mute and Deaf are the *server's* decisions and Suppress is the server's voice
// management; SelfMute and SelfDeaf are what the user asked for. They are kept
// apart because the failure this file exists to catch looks like a self-mute to
// the person pressing the button and like a suppress to nobody at all, and both
// make a user inaudible while every byte-counting test stays green.
type nativeUser struct {
	session         uint32
	name            string
	channel         uint32
	mute            bool
	deaf            bool
	suppress        bool
	selfMute        bool
	selfDeaf        bool
	prioritySpeaker bool
	recording       bool
	comment         string
}

func (u nativeUser) describe() string {
	return fmt.Sprintf("%s#%d(ch=%d mute=%v deaf=%v suppress=%v selfMute=%v selfDeaf=%v prio=%v)",
		u.name, u.session, u.channel, u.mute, u.deaf, u.suppress, u.selfMute, u.selfDeaf, u.prioritySpeaker)
}

// nativeAudio is one relayed voice packet.
type nativeAudio struct {
	sender      uint32
	context     uint32
	frameNumber uint64
	opus        []byte
	terminator  bool
	volume      float32
	position    []float32
}

// nativeStatsReply is what the server says about another client when asked
// through UserStats, which is how the desktop client learns a user's version and
// codec support.
type nativeStatsReply struct {
	session   uint32
	version   string
	release   string
	os        string
	opus      bool
	bandwidth uint32
}

// nativeClient is a connected Mumble session.
type nativeClient struct {
	t    *testing.T
	name string

	conn net.Conn
	udp  net.Conn
	addr string

	crypt    *nativeOCB2
	playback *nativePlayback

	mu            sync.Mutex
	self          uint32
	users         map[uint32]*nativeUser
	byName        map[string]uint32
	stats         map[uint32]nativeStatsReply
	maxBandwidth  uint32
	permissions   uint64
	serverVersion string
	denials       []string

	// frameNumber is Mumble's stream position counter, which counts 10 ms units
	// rather than packets. Two units per 20 ms frame is what a native client sends
	// and what every peer's jitter buffer expects.
	frameNumber uint64

	audio chan nativeAudio

	stop    chan struct{}
	stopped sync.Once
	done    chan struct{}

	// Counters, atomic because they are written by the reader goroutines and read
	// by the test goroutine. These tests run under the race detector.
	pingsSent      atomic.Int64
	pingsReplied   atomic.Int64
	audioIn        atomic.Int64
	audioUnparsed  atomic.Int64
	decryptFailure atomic.Int64
	controlSeen    atomic.Int64

	// serverOpus is the CodecVersion message's opus flag: the server's answer to
	// "does it believe this client speaks Opus", which it only sets if the
	// declaration in Authenticate was accepted.
	serverOpus atomic.Bool

	// nonceResyncs counts CryptSetup resyncs applied. A client that has to resync
	// has silently stopped decrypting for a while, which is worth seeing in a log
	// rather than inferring from a missing counter.
	nonceResyncs atomic.Int64
}

// resyncReply answers a server that wants our encrypt nonce, which is the third form
// of CryptSetup: only the nonce, no key, so the server can realign its decrypt side.
func (c *nativeClient) resyncReply(crypt *nativeOCB2) []byte {
	var m pbWriter
	m.bytesField(2, crypt.encryptNonce())
	return m.result()
}

// nativeDial connects, authenticates and brings up the voice channel.
//
// Voice setup is part of connecting rather than a later step on purpose: a client
// that can register but not speak is exactly the shape of an interoperability
// bug, so a test should not be able to reach one by accident.
func nativeDial(t *testing.T, addr, name, password string) *nativeClient {
	t.Helper()

	c := &nativeClient{
		t:      t,
		name:   name,
		addr:   addr,
		users:  map[uint32]*nativeUser{},
		byName: map[string]uint32{},
		stats:  map[uint32]nativeStatsReply{},
		audio:  make(chan nativeAudio, 1024),
		stop:   make(chan struct{}),
		done:   make(chan struct{}),
	}
	t.Cleanup(c.Close)

	conn, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatalf("native %s: tls dial %s: %v", name, addr, err)
	}
	c.conn = conn

	if err := c.handshake(password); err != nil {
		t.Fatalf("native %s: handshake: %v", name, err)
	}
	if err := c.startVoice(); err != nil {
		t.Fatalf("native %s: voice: %v", name, err)
	}

	c.playback = newNativePlayback(t)

	go c.readControl()
	go c.readVoice()
	go c.pingLoop()

	// The roster is asynchronous: ServerSync arrives before the channel tree and
	// the user list, because a client cannot interpret either without knowing its
	// own session id. Waiting here means a test's first assertion is not racing the
	// tree.
	c.AwaitUser(t, name, settle)
	return c
}

// handshake performs Version / Authenticate and waits for ServerSync.
func (c *nativeClient) handshake(password string) error {
	// version_v1 is the pre-1.5 encoding and version_v2 the packed one. Both are
	// sent because they are not redundant: an older server reads only the first,
	// and sending only the second tells a modern server nothing about the legacy
	// floor. Announcing a version at or above 1.5.0 is what makes the server frame
	// UDP with protobuf.
	var version pbWriter
	version.uint32Field(1, 1<<16|5<<8)
	version.uint64Field(5, 1<<48|5<<32)
	version.stringField(2, "mumble-neo-interop")
	version.stringField(3, "Linux")
	version.stringField(4, "native-probe")
	if err := c.write(nativeTypeVersion, version.result()); err != nil {
		return fmt.Errorf("version: %w", err)
	}

	// opus must be declared true. Without it murmur warns that this client cannot
	// hear anyone, and on a server that has switched to Opus-only it stops relaying
	// audio entirely -- a failure that is invisible in any test which also uses a
	// client that happens to declare it.
	var auth pbWriter
	auth.stringField(1, c.name)
	auth.stringField(2, password)
	auth.boolField(5, true)
	if err := c.write(nativeTypeAuthenticate, auth.result()); err != nil {
		return fmt.Errorf("authenticate: %w", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		typ, body, err := c.readFrame()
		if err != nil {
			return err
		}
		switch typ {
		case nativeTypeReject:
			fields, _ := parsePB(body)
			return fmt.Errorf("the server rejected %q: %s", c.name, fields.string(2))
		case nativeTypeServerSync:
			fields, err := parsePB(body)
			if err != nil {
				return err
			}
			c.mu.Lock()
			c.self = fields.uint32(1)
			c.maxBandwidth = fields.uint32(2)
			c.permissions = fields.uint(4)
			c.mu.Unlock()
			return nil
		default:
			// CryptSetup and CodecVersion both arrive before ServerSync and both
			// matter, so they go through the same handler as everything after it.
			if err := c.handle(typ, body); err != nil {
				return err
			}
		}
	}
	return errors.New("no ServerSync within 10s")
}

// startVoice dials the UDP port and confirms the mapping with a cleartext ping.
//
// The cleartext ping is the only thing allowed before the crypto state exists, and
// answering it is how a client learns the server can see its source address. The
// server replies unencrypted, which is also how this client learns the key
// material is usable before trusting it with audio.
func (c *nativeClient) startVoice() error {
	c.mu.Lock()
	crypt := c.crypt
	c.mu.Unlock()
	if crypt == nil {
		return errors.New("the server sent no CryptSetup")
	}

	udp, err := net.Dial("udp", c.addr)
	if err != nil {
		return fmt.Errorf("udp dial %s: %w", c.addr, err)
	}
	c.udp = udp

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var ping pbWriter
		ping.uint64Field(1, uint64(time.Now().UnixNano()))
		ping.boolField(2, true)
		if _, err := udp.Write(append([]byte{nativeUDPPing}, ping.result()...)); err != nil {
			return fmt.Errorf("udp ping: %w", err)
		}
		c.pingsSent.Add(1)

		if err := udp.SetReadDeadline(time.Now().Add(500 * time.Millisecond)); err != nil {
			return err
		}
		buf := make([]byte, 1024)
		n, err := udp.Read(buf)
		if err != nil {
			var nerr net.Error
			if errors.As(err, &nerr) && nerr.Timeout() {
				continue
			}
			return fmt.Errorf("udp ping reply: %w", err)
		}
		if n < 1 || buf[0] != nativeUDPPing {
			continue
		}
		c.pingsReplied.Add(1)
		c.t.Logf("native %s: voice path confirmed from %s", c.name, udp.LocalAddr())
		return nil
	}
	return errors.New("the server never answered a cleartext ping")
}

// pingLoop keeps the mapping warm the way a desktop client does. A voice path
// whose mapping has gone stale is silent and nothing else notices.
func (c *nativeClient) pingLoop() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-c.done:
			return
		case <-ticker.C:
			var ping pbWriter
			ping.uint64Field(1, uint64(time.Now().UnixNano()))
			if err := c.sendEncrypted(append([]byte{nativeUDPPing}, ping.result()...)); err != nil {
				return
			}
			c.pingsSent.Add(1)
		}
	}
}

// sendEncrypted wraps a plaintext in OCB2 and writes it to the voice socket.
func (c *nativeClient) sendEncrypted(plain []byte) error {
	c.mu.Lock()
	crypt := c.crypt
	udp := c.udp
	c.mu.Unlock()
	if crypt == nil || udp == nil {
		return errors.New("the voice path is not up")
	}
	_, err := udp.Write(crypt.encryptPacket(plain))
	return err
}

// nativeSendAudio transmits one Opus packet as ordinary speech.
//
// target 0 is the reserved "regular speech" id, so zero means "the channel I am
// in" rather than a registered whisper target. A gateway that put anything else
// here would be whispering or shouting: a native client in a different channel
// would hear nothing at all, while the gateway's own tests -- where both ends are
// the gateway -- stayed green.
//
// The frame counter advances by two because Mumble counts 10 ms units and this is
// one 20 ms packet. Getting that wrong is invisible to a byte comparison and fatal
// to a jitter buffer.
func (c *nativeClient) nativeSendAudio(target uint32, packet []byte, terminator bool) error {
	c.mu.Lock()
	c.frameNumber += 2
	frameNumber := c.frameNumber
	c.mu.Unlock()

	var a pbWriter
	a.uint32Field(1, target)
	a.uint64Field(4, frameNumber)
	a.bytesField(5, packet)
	if terminator {
		a.boolField(16, true)
	}
	return c.sendEncrypted(append([]byte{nativeUDPAudio}, a.result()...))
}

// nativeSetSelfMute tells the server this user has muted themselves.
//
// This is the flag murmur checks before relaying anything at all, which makes it
// the most effective way for a gateway to be inaudible while looking perfectly
// healthy to every other test.
func (c *nativeClient) nativeSetSelfMute(muted bool) error {
	c.mu.Lock()
	session := c.self
	c.mu.Unlock()

	var u pbWriter
	u.uint32Field(1, session)
	if muted {
		u.boolField(9, true)
	}
	return c.write(nativeTypeUserState, u.result())
}

// nativeJoinChannel moves this user into a channel, which is how a native client
// ends up somewhere it can hear a browser user.
func (c *nativeClient) nativeJoinChannel(channel uint32) error {
	c.mu.Lock()
	session := c.self
	c.mu.Unlock()

	var u pbWriter
	u.uint32Field(1, session)
	u.uint32Field(5, channel)
	return c.write(nativeTypeUserState, u.result())
}

// nativeQueryStats asks the server what it knows about another session, which is
// how a desktop client reads a peer's version and codec support.
func (c *nativeClient) nativeQueryStats(session uint32) error {
	var s pbWriter
	s.uint32Field(1, session)
	return c.write(nativeTypeUserStats, s.result())
}

// write frames and sends one control message.
//
// The control channel is
//
//	uint16 type | uint32 body length | body
//
// all big-endian, with the type being the message's index in Mumble's message list
// rather than a protobuf field number. That is what Connection::messageToNetwork
// writes and Connection::socketRead reads in mumble-voip/mumble, and it is not
// what the protobuf definitions suggest, which is the whole trap: the body is a
// bare message with nothing inside it saying what it is.
//
// A zero-length body is legal and common -- the server's keepalive is an empty
// Ping -- so the type always travels in the header, never in the body.
func (c *nativeClient) write(typ uint16, body []byte) error {
	frame := make([]byte, 6, 6+len(body))
	binary.BigEndian.PutUint16(frame[0:2], typ)
	binary.BigEndian.PutUint32(frame[2:6], uint32(len(body)))
	frame = append(frame, body...)

	_, err := c.conn.Write(frame)
	return err
}

// readFrame reads one control message.
func (c *nativeClient) readFrame() (uint16, []byte, error) {
	var header [6]byte
	if _, err := readFull(c.conn, header[:]); err != nil {
		return 0, nil, err
	}
	typ := binary.BigEndian.Uint16(header[0:2])
	length := binary.BigEndian.Uint32(header[2:6])
	if length > nativeMaxControlBody {
		return 0, nil, fmt.Errorf("control frame of type %d claims a %d byte body", typ, length)
	}
	body := make([]byte, length)
	if length > 0 {
		if _, err := readFull(c.conn, body); err != nil {
			return 0, nil, err
		}
	}
	return typ, body, nil
}

// nativeMaxControlBody bounds what this client will allocate for one frame. The
// length field is a uint32, so a desynchronised stream could otherwise ask for four
// gigabytes; real Mumble messages top out in the kilobytes even for large ACL
// lists.
const nativeMaxControlBody = 8 << 20

func readFull(conn net.Conn, buf []byte) (int, error) {
	read := 0
	for read < len(buf) {
		n, err := conn.Read(buf[read:])
		read += n
		if err != nil {
			return read, err
		}
	}
	return read, nil
}

// readControl dispatches the rest of the control stream for the session's life.
func (c *nativeClient) readControl() {
	defer close(c.done)
	for {
		typ, body, err := c.readFrame()
		if err != nil {
			return
		}
		c.controlSeen.Add(1)
		// A message this client does not understand must be ignored rather than
		// fatal: that is the forward-compatibility rule a newer server relies on.
		_ = c.handle(typ, body)
	}
}

// handle applies one control message to the client's view of the server.
func (c *nativeClient) handle(typ uint16, body []byte) error {
	fields, err := parsePB(body)
	if err != nil {
		return err
	}

	switch typ {
	case nativeTypeVersion:
		c.mu.Lock()
		c.serverVersion = strings.TrimSpace(fields.string(2))
		c.mu.Unlock()

	case nativeTypeCryptSetup:
		// CryptSetup carries three different things depending on when it arrives,
		// told apart by what is present rather than by when it arrives:
		//
		//   - key + both nonces: the initial handshake during authentication.
		//     server_nonce is the IV the server encrypts with, so it is our decrypt
		//     nonce; client_nonce is ours to encrypt with. The field names read
		//     backwards relative to their use, which is worth stating once.
		//   - server_nonce only: the answer to a resync this client requested because
		//     it had lost track of the server's nonce. Only the decrypt direction
		//     moves.
		//   - empty: the server has lost track of ours and wants it resent.
		//
		// Rebuilding the whole state from a resync answer is the easy mistake to make
		// and it is unrecoverable: the answer carries no key and no encrypt nonce, so
		// the rebuilt state either fails to build or silently keeps a decrypt nonce
		// the server has moved on from, and every voice packet is dropped from then on
		// while the roster and the chat keep working.
		c.mu.Lock()
		existing := c.crypt
		c.mu.Unlock()

		switch {
		case len(fields.bytes(1)) > 0:
			crypt, err := newNativeOCB2(fields.bytes(1), fields.bytes(2), fields.bytes(3))
			if err != nil {
				return err
			}
			c.mu.Lock()
			c.crypt = crypt
			c.mu.Unlock()

		case len(fields.bytes(3)) > 0 && existing != nil:
			if err := existing.setDecryptNonce(fields.bytes(3)); err != nil {
				return err
			}
			c.nonceResyncs.Add(1)
			c.t.Logf("native %s: applied a server nonce resync", c.name)

		case existing != nil:
			if err := c.write(nativeTypeCryptSetup, c.resyncReply(existing)); err != nil {
				return fmt.Errorf("reply to crypt setup: %w", err)
			}
		}

	case nativeTypeUserState:
		session := fields.uint32(1)
		c.mu.Lock()
		user, ok := c.users[session]
		if !ok {
			user = &nativeUser{session: session}
			c.users[session] = user
		}
		if fields.has(3) {
			if old := user.name; old != "" && old != fields.string(3) {
				delete(c.byName, old)
			}
			user.name = fields.string(3)
			c.byName[user.name] = session
		}
		user.channel = fields.uint32(5)
		user.mute = fields.bool(6)
		user.deaf = fields.bool(7)
		user.suppress = fields.bool(8)
		user.selfMute = fields.bool(9)
		user.selfDeaf = fields.bool(10)
		user.comment = fields.string(14)
		user.prioritySpeaker = fields.bool(18)
		user.recording = fields.bool(19)
		c.mu.Unlock()

	case nativeTypeUserRemove:
		session := fields.uint32(1)
		c.mu.Lock()
		if user, ok := c.users[session]; ok {
			delete(c.byName, user.name)
			delete(c.users, session)
		}
		c.mu.Unlock()

	case nativeTypePermissionDeny:
		reason := fields.string(4)
		c.mu.Lock()
		c.denials = append(c.denials, reason)
		c.mu.Unlock()

	case nativeTypeCodecVersion:
		// Recorded against our own roster entry so a test can tell whether the
		// server accepted this client's Opus declaration or warned about it.
		c.serverOpus.Store(fields.bool(4))

	case nativeTypeUserStats:
		c.handleStats(fields)
	}
	return nil
}

// handleStats records what the server reports about another client.
func (c *nativeClient) handleStats(fields pbFields) {
	reply := nativeStatsReply{
		session:   fields.uint32(1),
		opus:      fields.bool(19),
		bandwidth: fields.uint32(15),
	}
	// Version carries both encodings: version_v2 is the packed 64-bit form and
	// release is the name the client chose for itself, which is what a person
	// debugging a deployment reads.
	if version, err := parsePB(fields.bytes(12)); err == nil {
		reply.release = version.string(2)
		reply.os = version.string(3)
		if v2 := version.uint(5); v2 != 0 {
			reply.version = fmt.Sprintf("%d.%d.%d",
				(v2>>48)&0xFFFF, (v2>>32)&0xFFFF, (v2>>16)&0xFFFF)
		}
	}
	c.mu.Lock()
	c.stats[reply.session] = reply
	c.mu.Unlock()
}

// StatsFor returns what the server last reported about a session.
func (c *nativeClient) StatsFor(session uint32) (nativeStatsReply, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	reply, ok := c.stats[session]
	return reply, ok
}

// readVoice decrypts and dispatches the voice socket until the test is done.
func (c *nativeClient) readVoice() {
	buf := make([]byte, 1024)
	for {
		select {
		case <-c.stop:
			return
		default:
		}
		if err := c.udp.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
			return
		}
		n, err := c.udp.Read(buf)
		if err != nil {
			var nerr net.Error
			if errors.As(err, &nerr) && nerr.Timeout() {
				continue
			}
			return
		}

		c.mu.Lock()
		crypt := c.crypt
		c.mu.Unlock()
		if crypt == nil {
			continue
		}

		plain, err := crypt.decryptPacket(buf[:n])
		if err != nil {
			c.decryptFailure.Add(1)
			continue
		}
		if len(plain) == 0 {
			continue
		}

		switch plain[0] {
		case nativeUDPPing:
			c.pingsReplied.Add(1)
		case nativeUDPAudio:
			fields, err := parsePB(plain[1:])
			if err != nil {
				c.audioUnparsed.Add(1)
				continue
			}
			c.audioIn.Add(1)
			frame := nativeAudio{
				sender:      fields.uint32(3),
				context:     fields.uint32(2),
				frameNumber: fields.uint(4),
				terminator:  fields.bool(16),
				volume:      fields.float(7),
			}
			if opus := fields.bytes(5); len(opus) > 0 {
				frame.opus = append([]byte(nil), opus...)
			}
			if pos := fields.floats(6); len(pos) > 0 {
				frame.position = pos
			}
			select {
			case c.audio <- frame:
			default:
				// A full queue means nobody is asserting. Dropping mirrors a
				// jitter buffer; blocking would stall the voice socket.
			}
		}
	}
}

// Session reports this client's Mumble session id.
func (c *nativeClient) Session() uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.self
}

// UserNamed returns a roster entry by name.
func (c *nativeClient) UserNamed(name string) (nativeUser, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	session, ok := c.byName[name]
	if !ok {
		return nativeUser{}, false
	}
	user, ok := c.users[session]
	if !ok {
		return nativeUser{}, false
	}
	return *user, true
}

// AwaitUser blocks until a name is on this client's roster.
func (c *nativeClient) AwaitUser(t *testing.T, name string, within time.Duration) nativeUser {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if user, ok := c.UserNamed(name); ok {
			return user
		}
		select {
		case <-c.done:
			t.Fatalf("native %s: the control channel closed while waiting for %q", c.name, name)
		case <-time.After(25 * time.Millisecond):
		}
	}
	t.Fatalf("native %s: %q never appeared on the roster within %s; saw %s",
		c.name, name, within, c.Roster())
	return nativeUser{}
}

// AwaitUserState blocks until a user's flags match what the test expects, and
// reports the last state seen when they never do.
func (c *nativeClient) AwaitUserState(t *testing.T, name string, within time.Duration, want func(nativeUser) bool) nativeUser {
	t.Helper()
	deadline := time.Now().Add(within)
	var last nativeUser
	for time.Now().Before(deadline) {
		if user, ok := c.UserNamed(name); ok {
			last = user
			if want(user) {
				return user
			}
		}
		select {
		case <-c.done:
			t.Fatalf("native %s: the control channel closed while waiting for %q's state", c.name, name)
		case <-time.After(25 * time.Millisecond):
		}
	}
	t.Fatalf("native %s: %q never reached the expected state within %s; last seen %s",
		c.name, name, within, last.describe())
	return nativeUser{}
}

// Roster renders the roster for a failure message.
func (c *nativeClient) Roster() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	parts := make([]string, 0, len(c.users))
	for _, user := range c.users {
		parts = append(parts, user.describe())
	}
	return strings.Join(parts, "; ")
}

// Denials returns every PermissionDenied reason received.
func (c *nativeClient) Denials() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.denials...)
}

// Close tears the session down.
func (c *nativeClient) Close() {
	c.stopped.Do(func() {
		close(c.stop)
		if c.udp != nil {
			_ = c.udp.Close()
		}
		if c.conn != nil {
			_ = c.conn.Close()
		}
	})
}

// nativeAwaitAudio waits for one speaker's audio to be admitted by the playback
// model, which is the only definition of "heard" this file recognises.
func (c *nativeClient) nativeAwaitAudio(t *testing.T, sender uint32, within time.Duration) (nativeAudio, error) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		select {
		case frame := <-c.audio:
			if frame.sender != sender {
				continue
			}
			if err := c.playback.offer(frame); err != nil {
				return frame, err
			}
			return frame, nil
		case <-c.done:
			t.Fatalf("native %s: the control channel closed while waiting for audio from session %d", c.name, sender)
		case <-time.After(25 * time.Millisecond):
		}
	}
	return nativeAudio{}, fmt.Errorf("no audio from session %d within %s", sender, within)
}

// nativeDrainAudio admits want more packets from a speaker, returning how many
// were still missing when the stream went quiet or the deadline passed.
//
// It returns on a lull rather than waiting for silence: a continuous stream never
// stops, so a "wait until quiet" implementation would time out on the case that
// matters most.
func (c *nativeClient) nativeDrainAudio(sender uint32, want int, within time.Duration) int {
	deadline := time.After(within)
	quiet := time.NewTimer(0)
	if !quiet.Stop() {
		<-quiet.C
	}
	defer quiet.Stop()

	missing := want
	for {
		select {
		case frame := <-c.audio:
			if frame.sender != sender {
				continue
			}
			if err := c.playback.offer(frame); err != nil {
				c.t.Logf("native %s: a packet from session %d would not be played: %v", c.name, sender, err)
				continue
			}
			missing--
			if missing <= 0 {
				return 0
			}
			if !quiet.Stop() {
				select {
				case <-quiet.C:
				default:
				}
			}
			quiet.Reset(150 * time.Millisecond)
		case <-c.done:
			return missing
		case <-quiet.C:
			return missing
		case <-deadline:
			return missing
		}
	}
}

// nativeStats renders the client's own counters for a log or a failure message.
func (c *nativeClient) nativeStats() string {
	c.mu.Lock()
	crypt := c.crypt
	c.mu.Unlock()

	var good, late, lost uint32
	if crypt != nil {
		good, late, lost = crypt.good.Load(), crypt.late.Load(), crypt.lost.Load()
	}
	return fmt.Sprintf("pings sent=%d replied=%d audio in=%d unparsed=%d decrypt failures=%d "+
		"control messages=%d ocb2 good=%d late=%d lost=%d | %s",
		c.pingsSent.Load(), c.pingsReplied.Load(), c.audioIn.Load(), c.audioUnparsed.Load(),
		c.decryptFailure.Load(), c.controlSeen.Load(), good, late, lost, c.playback.describe())
}

// ---------------------------------------------------------------------------
// what a native client does with audio before playing it
// ---------------------------------------------------------------------------

// nativePlayback models AudioOutputSpeech's admission rules.
//
// The point is not to reproduce Mumble's mixer. It is the two gates in front of
// it, because they are the two ways a byte-perfect relay is still inaudible.
type nativePlayback struct {
	t *testing.T

	dec *opusprobe.Decoder

	mu            sync.Mutex
	lastTimestamp uint64
	haveTimestamp bool
	firstFrame    uint64

	played        int
	decoded       int
	peak          float32
	droppedSample int
	droppedLate   int
	rejected      []string
}

// newNativePlayback builds the model, using libopus when it is available.
//
// libopus is preferred because it is the library a desktop client actually uses,
// so the sample counts are the real ones rather than a reimplementation of them.
// The pure-Go fallback parses the Opus table of contents, which is enough to catch
// a payload that is not Opus at all but cannot see inside a packet whose declared
// length disagrees with its contents.
func newNativePlayback(t *testing.T) *nativePlayback {
	t.Helper()
	p := &nativePlayback{t: t}
	dec, err := opusprobe.NewDecoder()
	if err != nil {
		t.Logf("native interop: %v", err)
		t.Logf("native interop: falling back to reading Opus table-of-contents bytes only, so that " +
			"packets are not decoded. Set MN_OPUS_LIB to a libopus.so to assert decodability.")
		return p
	}
	p.dec = dec
	return p
}

// offer runs one received packet through the gates. A non-nil error means a
// desktop Mumble client would not have played it.
func (p *nativePlayback) offer(frame nativeAudio) error {
	if len(frame.opus) == 0 {
		return nil
	}

	perChannel, err := p.samplesOf(frame.opus)
	if err != nil {
		return err
	}

	// Mumble's decoder is always created in stereo, and it doubles libopus's
	// per-channel count before checking divisibility.
	total := perChannel * 2
	if total%opusprobe.FrameSize != 0 {
		p.mu.Lock()
		p.droppedSample++
		p.mu.Unlock()
		return fmt.Errorf("%d samples is not a whole number of %d ms frames, so this packet is dropped outright",
			total, opusprobe.FrameMillis)
	}

	// The jitter buffer is addressed by frame number scaled by the frame size, so a
	// counter that does not advance leaves the buffer empty and one that jumps
	// ahead leaves it overfull. Either way the output goes quiet while packets keep
	// arriving, which is what a byte-counting test cannot see.
	p.mu.Lock()
	if p.haveTimestamp && frame.frameNumber <= p.lastTimestamp {
		p.droppedLate++
		detail := fmt.Sprintf("frame number %d does not advance past %d", frame.frameNumber, p.lastTimestamp)
		p.rejected = append(p.rejected, detail)
		p.mu.Unlock()
		return errors.New(detail)
	}
	if !p.haveTimestamp {
		p.firstFrame = frame.frameNumber
		p.haveTimestamp = true
	}
	p.lastTimestamp = frame.frameNumber
	p.mu.Unlock()

	p.mu.Lock()
	p.played++
	p.mu.Unlock()
	if p.dec == nil {
		return nil
	}

	pcm, err := p.dec.Decode(frame.opus)
	if err != nil {
		p.mu.Lock()
		p.droppedSample++
		p.rejected = append(p.rejected, "libopus refused the packet: "+err.Error())
		p.mu.Unlock()
		return err
	}

	p.mu.Lock()
	p.decoded++
	for _, v := range pcm {
		if a := abs32(v); a > p.peak {
			p.peak = a
		}
	}
	p.mu.Unlock()
	return nil
}

// samplesOf reports how many samples per channel a packet holds.
func (p *nativePlayback) samplesOf(packet []byte) (int, error) {
	if p.dec != nil {
		n, err := p.dec.PacketSamples(packet)
		if err != nil {
			return 0, err
		}
		if n <= 0 {
			return 0, fmt.Errorf("libopus reports no samples for a %d byte packet", len(packet))
		}
		return n, nil
	}
	n, ok := opusSamplesFromTOC(packet)
	if !ok {
		return 0, fmt.Errorf("cannot tell how many samples this %d byte packet holds", len(packet))
	}
	return n, nil
}

// opusSamplesFromTOC computes a single-frame Opus packet's sample count from its
// first byte, which is the RFC 6716 section 3.1 table of contents.
//
// Only single-frame configurations are handled, deliberately rather than
// conveniently: a packet carrying two or more frames takes its per-frame sizes
// from a table this does not carry, and guessing would produce a confident wrong
// answer. libopus handles every configuration, so this path only runs where the
// codec is missing.
func opusSamplesFromTOC(packet []byte) (int, bool) {
	if len(packet) < 1 {
		return 0, false
	}
	config := packet[0] >> 3
	if packet[0]&0x3 != 0 {
		// Two, three or four frames, or an arbitrary count in configuration 31.
		return 0, false
	}
	// Samples per channel at 48 kHz for configurations 0 to 11, all of which hold
	// a single frame. 0-3 SILK NB at 10/20/40/60 ms, 4-5 hybrid SWB at 10/20,
	// 6-7 hybrid FB at 10/20, 8-11 CELT NB at 2.5/5/10/20.
	table := [12]int{480, 960, 1920, 2880, 480, 960, 480, 960, 120, 240, 480, 960}
	if int(config) >= len(table) {
		return 0, false
	}
	return table[config], true
}

func abs32(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

// describe renders the model's counters.
func (p *nativePlayback) describe() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	rejected := p.rejected
	if len(rejected) > 3 {
		rejected = rejected[:3]
	}
	return fmt.Sprintf("playback admitted=%d decoded=%d peak=%.4f dropped-not-playable=%d dropped-stale=%d first=%d last=%d%s",
		p.played, p.decoded, p.peak, p.droppedSample, p.droppedLate, p.firstFrame, p.lastTimestamp,
		formatRejections(rejected))
}

func formatRejections(rejected []string) string {
	if len(rejected) == 0 {
		return ""
	}
	return " (" + strings.Join(rejected, "; ") + ")"
}

// loudest reports the loudest decoded sample, which is how "the audio is real"
// becomes an assertion rather than a hope.
func (p *nativePlayback) loudest() float32 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.peak
}

// admitted reports how many packets the model accepted for playback.
func (p *nativePlayback) admitted() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.played
}
