// Package classictest is a minimal classic Mumble client for tests: it
// speaks the protocol a stock Mumble 1.3-1.5 client speaks, built on
// mumblewire and cryptstate, so the same code can be pointed at murmur (to
// prove those packages against the real implementation) and at mumble-neo's
// classic gateway (to prove the gateway).
//
// What it does: TLS with an optional client certificate; Version and
// Authenticate; keeps the channel and user state the server sends; answers
// CryptSetup (key setup and both resync directions); TCP Ping on a timer;
// encrypted UDP pings, and voice over UDP once a ping came back, or over the
// UDPTunnel when told to or when UDP does not answer. It picks the UDP
// packet format from the lower of its own announced version and the
// server's (mumblewire.FormatFor), as upstream clients do.
//
// What it does not: audio. SendAudio sends the Opus bytes it is given, as
// they are; received voice is handed out undecoded (Audio).
package classictest

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/cryptstate"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
)

// Path is how a voice packet travelled.
type Path uint8

const (
	PathUDP Path = iota
	PathTunnel
)

func (p Path) String() string {
	if p == PathUDP {
		return "udp"
	}
	return "tunnel"
}

// Config configures a Client. Addr and Username are required.
type Config struct {
	// Addr is the server's host:port, for both TCP and UDP.
	Addr     string
	Username string
	Password string
	Tokens   []string
	// Version is the version announced; default 1.5.0. Below 1.5 only
	// version_v1 is sent, as a 1.4 client does, and a 1.5 server then uses
	// the legacy UDP format with this client.
	Version mumblewire.Version
	// Release and OS fill the Version message; defaults name this package.
	Release, OS string
	// Certificate is the TLS client certificate, if any (see SelfSignedCert).
	Certificate *tls.Certificate
	// PingInterval paces the TCP and UDP pings; default 5 s. UDP counts as
	// working while a UDP ping came back within three intervals.
	PingInterval time.Duration
	// Tunnel starts with voice over the TCP tunnel and no UDP at all.
	Tunnel bool
	// OnMessage, if set, sees every control message after the client has
	// handled it, on the reader goroutine.
	OnMessage func(mumblewire.MessageType, proto.Message)
	// Logf, if set, receives a line per notable event.
	Logf func(format string, args ...any)
}

// Received is a voice packet the server sent.
type Received struct {
	mumblewire.Audio
	Via Path
	At  time.Time
}

// Client is a connected classic client. Its methods are safe for concurrent
// use.
type Client struct {
	cfg  Config
	conn *tls.Conn
	w    *mumblewire.Writer
	udp  *net.UDPConn

	cryptMu     sync.Mutex
	crypt       cryptstate.CryptState
	lastRequest time.Time // last resync request
	lastIVByte  byte      // first byte of the last UDP packet sent (tests)

	mu            sync.Mutex
	changed       chan struct{} // closed and replaced on every state change
	serverVersion mumblewire.Version
	format        mumblewire.Format
	session       uint32
	synced        bool
	users         map[uint32]*mumblepb.UserState
	channels      map[uint32]*mumblepb.ChannelState
	serverSync    *mumblepb.ServerSync
	serverPing    *mumblepb.Ping
	tcpPongs      int
	udpPongs      int
	lastUDPPong   time.Time
	udpEcho       map[uint64]chan struct{}
	tcpEcho       map[uint64]chan struct{}
	tunnel        bool
	udpSent       uint32
	tcpSent       uint32
	dropped       int
	err           error

	audio     chan Received
	done      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

// ErrClosed is returned once the connection is gone; Err tells why.
var ErrClosed = errors.New("classictest: connection closed")

// Dial connects, authenticates and returns once the server sent ServerSync
// (or fails on Reject, a connection error or ctx).
func Dial(ctx context.Context, cfg Config) (*Client, error) {
	if cfg.Version == 0 {
		cfg.Version = mumblewire.MakeVersion(1, 5, 0)
	}
	if cfg.Release == "" {
		cfg.Release = "mumble-neo classictest"
	}
	if cfg.OS == "" {
		cfg.OS = "Go"
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = 5 * time.Second
	}
	tlsCfg := &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}
	if cfg.Certificate != nil {
		tlsCfg.Certificates = []tls.Certificate{*cfg.Certificate}
	}
	d := tls.Dialer{Config: tlsCfg}
	nc, err := d.DialContext(ctx, "tcp", cfg.Addr)
	if err != nil {
		return nil, err
	}
	c := &Client{
		cfg:      cfg,
		conn:     nc.(*tls.Conn),
		w:        mumblewire.NewWriter(nc),
		changed:  make(chan struct{}),
		users:    make(map[uint32]*mumblepb.UserState),
		channels: make(map[uint32]*mumblepb.ChannelState),
		udpEcho:  make(map[uint64]chan struct{}),
		tcpEcho:  make(map[uint64]chan struct{}),
		tunnel:   cfg.Tunnel,
		audio:    make(chan Received, 4096),
		done:     make(chan struct{}),
	}
	auth := &mumblepb.Authenticate{
		Username: proto.String(cfg.Username),
		Tokens:   cfg.Tokens,
		Opus:     proto.Bool(true),
	}
	if cfg.Password != "" {
		auth.Password = proto.String(cfg.Password)
	}
	for _, m := range []proto.Message{mumblewire.VersionMessage(cfg.Version, cfg.Release, cfg.OS, ""), auth} {
		if err := c.w.WriteMessage(m); err != nil {
			nc.Close()
			return nil, err
		}
	}
	c.wg.Go(c.readTCP)

	if err := c.waitLocked(ctx, func() bool { return c.synced }); err != nil {
		c.Close()
		return nil, err
	}
	if !cfg.Tunnel {
		if err := c.openUDP(); err != nil {
			c.Close()
			return nil, err
		}
	}
	c.wg.Go(c.pingLoop)
	return c, nil
}

func (c *Client) logf(format string, args ...any) {
	if c.cfg.Logf != nil {
		c.cfg.Logf("[%s] "+format, append([]any{c.cfg.Username}, args...)...)
	}
}

// notifyLocked wakes Wait callers. c.mu must be held.
func (c *Client) notifyLocked() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// Wait blocks until cond returns true, the connection closes (Err) or ctx
// ends. cond is evaluated now and after every state change (a control
// message, a UDP ping echo); it may call the client's methods.
func (c *Client) Wait(ctx context.Context, cond func(*Client) bool) error {
	for {
		c.mu.Lock()
		err, ch := c.err, c.changed
		c.mu.Unlock()
		if cond(c) {
			return nil
		}
		if err != nil {
			return err
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// waitLocked is Wait for a condition evaluated with c.mu held.
func (c *Client) waitLocked(ctx context.Context, cond func() bool) error {
	for {
		c.mu.Lock()
		ok, err, ch := cond(), c.err, c.changed
		c.mu.Unlock()
		if ok {
			return nil
		}
		if err != nil {
			return err
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (c *Client) fail(err error) {
	c.mu.Lock()
	if c.err == nil {
		c.err = err
		c.notifyLocked()
	}
	u := c.udp
	c.mu.Unlock()
	c.closeOnce.Do(func() {
		close(c.done)
		c.conn.Close()
		if u != nil {
			u.Close()
		}
	})
}

// Close disconnects and waits for the client's goroutines.
func (c *Client) Close() error {
	c.fail(ErrClosed)
	c.wg.Wait()
	return nil
}

// Done is closed when the connection is gone.
func (c *Client) Done() <-chan struct{} { return c.done }

// Err is why the connection is gone (nil while it is up).
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// Send writes a control message.
func (c *Client) Send(m proto.Message) error { return c.w.WriteMessage(m) }

func (c *Client) readTCP() {
	r := mumblewire.NewReader(c.conn)
	for {
		t, m, err := r.ReadMessage()
		if err != nil {
			c.fail(fmt.Errorf("classictest: read: %w", err))
			return
		}
		if m == nil {
			continue
		}
		if err := c.handle(t, m); err != nil {
			c.fail(err)
			return
		}
		if c.cfg.OnMessage != nil {
			c.cfg.OnMessage(t, m)
		}
	}
}

func (c *Client) handle(t mumblewire.MessageType, m proto.Message) error {
	switch m := m.(type) {
	case *mumblepb.UDPTunnel:
		c.handleVoicePacket(m.Packet, PathTunnel)
		return nil
	case *mumblepb.CryptSetup:
		return c.handleCryptSetup(m)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	defer c.notifyLocked()
	switch m := m.(type) {
	case *mumblepb.Version:
		c.serverVersion = mumblewire.VersionOf(m)
		c.logf("server version %s (%s)", c.serverVersion, m.GetRelease())
	case *mumblepb.Reject:
		return fmt.Errorf("classictest: rejected: %s: %s", m.GetType(), m.GetReason())
	case *mumblepb.ServerSync:
		c.session = m.GetSession()
		c.serverSync = m
		c.format = mumblewire.FormatFor(min(c.cfg.Version, c.serverVersion))
		c.synced = true
		c.logf("synced: session %d, UDP format %s", c.session, c.format)
	case *mumblepb.ChannelState:
		if old := c.channels[m.GetChannelId()]; old != nil {
			proto.Merge(old, m)
		} else {
			c.channels[m.GetChannelId()] = m
		}
	case *mumblepb.ChannelRemove:
		delete(c.channels, m.GetChannelId())
	case *mumblepb.UserState:
		if old := c.users[m.GetSession()]; old != nil {
			proto.Merge(old, m)
		} else {
			c.users[m.GetSession()] = m
		}
	case *mumblepb.UserRemove:
		delete(c.users, m.GetSession())
		if c.synced && m.GetSession() == c.session {
			return fmt.Errorf("classictest: removed from server: %s", m.GetReason())
		}
	case *mumblepb.Ping:
		c.tcpPongs++
		c.serverPing = m
		if ch := c.tcpEcho[m.GetTimestamp()]; ch != nil {
			close(ch)
			delete(c.tcpEcho, m.GetTimestamp())
		}
	}
	return nil
}

// handleCryptSetup implements both sides of Mumble's CryptSetup exchange
// (upstream MainWindow::msgCryptSetup): key setup, the server's answer to
// our resync request, and the server's own resync request.
func (c *Client) handleCryptSetup(m *mumblepb.CryptSetup) error {
	c.cryptMu.Lock()
	defer c.cryptMu.Unlock()
	switch {
	case len(m.Key) > 0 && len(m.ClientNonce) > 0 && len(m.ServerNonce) > 0:
		// The client encrypts with client_nonce, decrypts with server_nonce.
		if err := c.crypt.SetKey(m.Key, m.ClientNonce, m.ServerNonce); err != nil {
			return fmt.Errorf("classictest: CryptSetup: %w", err)
		}
		c.logf("crypt key set")
	case len(m.ServerNonce) > 0:
		if err := c.crypt.SetDecryptIV(m.ServerNonce); err != nil {
			return fmt.Errorf("classictest: CryptSetup resync: %w", err)
		}
		c.crypt.Resync++
		c.logf("decrypt IV resynced by server")
	default:
		// The server lost track of our encrypt IV: tell it.
		c.logf("server asked for our encrypt IV")
		return c.w.WriteMessage(&mumblepb.CryptSetup{ClientNonce: c.crypt.EncryptIV()})
	}
	return nil
}

func (c *Client) openUDP() error {
	raddr, err := net.ResolveUDPAddr("udp", c.cfg.Addr)
	if err != nil {
		return err
	}
	u, err := net.DialUDP("udp", nil, raddr)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if c.err != nil { // closed meanwhile: fail did not see this socket
		c.mu.Unlock()
		u.Close()
		return c.err
	}
	c.udp = u
	c.mu.Unlock()
	c.wg.Go(c.readUDP)
	// A first ping right away, so UDP is known to work as early as possible.
	_ = c.sendUDPPing(uint64(time.Now().UnixNano()))
	return nil
}

func (c *Client) readUDP() {
	buf := make([]byte, 2048)
	var plain []byte
	for {
		n, err := c.udp.Read(buf)
		if err != nil {
			select {
			case <-c.done:
				return
			default:
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue // e.g. ICMP port unreachable surfacing as a read error
		}
		c.cryptMu.Lock()
		plain, err = c.crypt.Decrypt(plain[:0], buf[:n])
		var resync bool
		if err != nil && time.Since(c.crypt.LastGood) > 5*time.Second && time.Since(c.lastRequest) > 5*time.Second {
			c.lastRequest = time.Now()
			resync = true
		}
		c.cryptMu.Unlock()
		if err != nil {
			c.logf("UDP decrypt: %v", err)
			if resync {
				c.logf("asking the server to resync")
				_ = c.w.WriteMessage(&mumblepb.CryptSetup{})
			}
			continue
		}
		c.handleVoicePacket(plain, PathUDP)
	}
}

// handleVoicePacket handles a decrypted UDP packet or a tunnelled one.
func (c *Client) handleVoicePacket(b []byte, via Path) {
	c.mu.Lock()
	f := c.format
	c.mu.Unlock()
	p, err := mumblewire.DecodePacket(b, f, mumblewire.ToClient)
	if err != nil {
		c.logf("%s packet: %v", via, err)
		return
	}
	switch p.Kind {
	case mumblewire.KindPing:
		if via != PathUDP {
			return
		}
		c.mu.Lock()
		c.udpPongs++
		c.lastUDPPong = time.Now()
		if ch := c.udpEcho[p.Ping.Timestamp]; ch != nil {
			close(ch)
			delete(c.udpEcho, p.Ping.Timestamp)
		}
		c.notifyLocked()
		c.mu.Unlock()
	case mumblewire.KindAudio:
		a := p.Audio
		a.Opus = append([]byte(nil), a.Opus...)
		select {
		case c.audio <- Received{Audio: a, Via: via, At: time.Now()}:
		default:
			c.mu.Lock()
			c.dropped++
			c.mu.Unlock()
		}
	}
}

func (c *Client) sendUDPPing(ts uint64) error {
	c.mu.Lock()
	f, u := c.format, c.udp
	c.mu.Unlock()
	if u == nil {
		return errors.New("classictest: no UDP socket (tunnel mode)")
	}
	pkt, err := mumblewire.AppendPing(nil, f, mumblewire.ToServer, &mumblewire.Ping{Timestamp: ts})
	if err != nil {
		return err
	}
	return c.writeUDP(pkt)
}

func (c *Client) writeUDP(plain []byte) error {
	c.cryptMu.Lock()
	if !c.crypt.Valid() {
		c.cryptMu.Unlock()
		return errors.New("classictest: no UDP key yet")
	}
	pkt := c.crypt.Encrypt(nil, plain)
	c.lastIVByte = pkt[0]
	c.cryptMu.Unlock()
	_, err := c.udp.Write(pkt)
	c.mu.Lock()
	c.udpSent++
	c.mu.Unlock()
	return err
}

func (c *Client) pingLoop() {
	t := time.NewTicker(c.cfg.PingInterval)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
		}
		ts := uint64(time.Now().UnixNano())
		c.cryptMu.Lock()
		ping := &mumblepb.Ping{
			Timestamp: proto.Uint64(ts),
			Good:      proto.Uint32(c.crypt.Good),
			Late:      proto.Uint32(c.crypt.Late),
			Lost:      proto.Uint32(c.crypt.Lost),
			Resync:    proto.Uint32(c.crypt.Resync),
		}
		c.cryptMu.Unlock()
		c.mu.Lock()
		ping.UdpPackets = proto.Uint32(c.udpSent)
		ping.TcpPackets = proto.Uint32(c.tcpSent)
		tunnel, hasUDP := c.tunnel, c.udp != nil
		c.mu.Unlock()
		if err := c.w.WriteMessage(ping); err != nil {
			c.fail(fmt.Errorf("classictest: TCP ping: %w", err))
			return
		}
		if hasUDP && !tunnel {
			_ = c.sendUDPPing(ts)
		}
	}
}

// PingUDP sends one UDP ping and waits for the server's echo, returning the
// round trip. An echo proves both directions of the encryption work.
func (c *Client) PingUDP(ctx context.Context) (time.Duration, error) {
	ts := uint64(time.Now().UnixNano())
	ch := make(chan struct{})
	c.mu.Lock()
	c.udpEcho[ts] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.udpEcho, ts)
		c.mu.Unlock()
	}()
	start := time.Now()
	if err := c.sendUDPPing(ts); err != nil {
		return 0, err
	}
	select {
	case <-ch:
		return time.Since(start), nil
	case <-c.done:
		return 0, c.Err()
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

// SyncTCP sends a TCP Ping and waits for the server's reply: a barrier,
// since the server handles a connection's messages in order, so whatever was
// sent before (a UDPTunnel switching to the tunnel, say) has taken effect.
func (c *Client) SyncTCP(ctx context.Context) error {
	ts := uint64(time.Now().UnixNano())
	ch := make(chan struct{})
	c.mu.Lock()
	c.tcpEcho[ts] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.tcpEcho, ts)
		c.mu.Unlock()
	}()
	if err := c.w.WriteMessage(&mumblepb.Ping{Timestamp: proto.Uint64(ts)}); err != nil {
		return err
	}
	select {
	case <-ch:
		return nil
	case <-c.done:
		return c.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// UDPWorking reports whether a UDP ping came back within three ping
// intervals and the client is not in tunnel mode.
func (c *Client) UDPWorking() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.udpWorkingLocked()
}

func (c *Client) udpWorkingLocked() bool {
	return !c.tunnel && c.udp != nil && !c.lastUDPPong.IsZero() &&
		time.Since(c.lastUDPPong) < 3*c.cfg.PingInterval
}

// SetTunnel switches voice to the TCP tunnel (true) or back to UDP. Turning
// it on also sends a tunnelled ping: murmur sends a client's voice over the
// tunnel from the moment it receives any UDPTunnel message from it, and
// over UDP again only once the client sends voice over UDP.
func (c *Client) SetTunnel(on bool) error {
	c.mu.Lock()
	c.tunnel = on
	f := c.format
	c.mu.Unlock()
	if !on {
		return nil
	}
	pkt, err := mumblewire.AppendPing(nil, f, mumblewire.ToServer, &mumblewire.Ping{Timestamp: uint64(time.Now().UnixNano())})
	if err != nil {
		return err
	}
	return c.sendTunnel(pkt)
}

func (c *Client) sendTunnel(pkt []byte) error {
	c.mu.Lock()
	c.tcpSent++
	c.mu.Unlock()
	return c.w.WriteFrame(mumblewire.TypeUDPTunnel, pkt)
}

// SendAudio sends one voice packet (a.Sender is ignored) over UDP when UDP
// works and the client is not in tunnel mode, else over the tunnel, and
// says which.
func (c *Client) SendAudio(a mumblewire.Audio) (Path, error) {
	c.mu.Lock()
	f, useUDP := c.format, c.udpWorkingLocked()
	c.mu.Unlock()
	pkt, err := mumblewire.AppendAudio(nil, f, mumblewire.ToServer, &a)
	if err != nil {
		return 0, err
	}
	if useUDP {
		return PathUDP, c.writeUDP(pkt)
	}
	return PathTunnel, c.sendTunnel(pkt)
}

// Audio delivers received voice packets (the channel holds 4096; packets
// beyond are counted in Dropped).
func (c *Client) Audio() <-chan Received { return c.audio }

// Session is our session id.
func (c *Client) Session() uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.session
}

// ServerVersion is the version the server announced.
func (c *Client) ServerVersion() mumblewire.Version {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.serverVersion
}

// Format is the UDP packet format in use.
func (c *Client) Format() mumblewire.Format {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.format
}

// ServerSync is the ServerSync message received.
func (c *Client) ServerSync() *mumblepb.ServerSync {
	c.mu.Lock()
	defer c.mu.Unlock()
	return proto.Clone(c.serverSync).(*mumblepb.ServerSync)
}

// Users returns a copy of the users the server announced, by session.
func (c *Client) Users() map[uint32]*mumblepb.UserState {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make(map[uint32]*mumblepb.UserState, len(c.users))
	for k, v := range c.users {
		out[k] = proto.Clone(v).(*mumblepb.UserState)
	}
	return out
}

// Channels returns a copy of the channels the server announced, by id.
func (c *Client) Channels() map[uint32]*mumblepb.ChannelState {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make(map[uint32]*mumblepb.ChannelState, len(c.channels))
	for k, v := range c.channels {
		out[k] = proto.Clone(v).(*mumblepb.ChannelState)
	}
	return out
}

// WaitUser waits until a user with this name is announced and returns its
// state.
func (c *Client) WaitUser(ctx context.Context, name string) (*mumblepb.UserState, error) {
	var found *mumblepb.UserState
	err := c.waitLocked(ctx, func() bool {
		for _, u := range c.users {
			if u.GetName() == name {
				found = proto.Clone(u).(*mumblepb.UserState)
				return true
			}
		}
		return false
	})
	return found, err
}

// WaitUDP waits until UDP works (a UDP ping came back).
func (c *Client) WaitUDP(ctx context.Context) error {
	return c.waitLocked(ctx, c.udpWorkingLocked)
}

// Stats are a client's counters.
type Stats struct {
	// Good, Late, Lost and Resync are our decrypt statistics.
	Good, Late, Lost, Resync uint32
	// TCPPongs and UDPPongs count the pings the server answered.
	TCPPongs, UDPPongs int
	// Server is the server's last TCP Ping reply: its counters of our UDP
	// packets (murmur reports its decrypt statistics for us there).
	Server *mumblepb.Ping
	// Dropped counts voice packets lost because Audio was full.
	Dropped int
}

// Stats returns the current counters.
func (c *Client) Stats() Stats {
	c.cryptMu.Lock()
	s := Stats{Good: c.crypt.Good, Late: c.crypt.Late, Lost: c.crypt.Lost, Resync: c.crypt.Resync}
	c.cryptMu.Unlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	s.TCPPongs, s.UDPPongs, s.Dropped = c.tcpPongs, c.udpPongs, c.dropped
	if c.serverPing != nil {
		s.Server = proto.Clone(c.serverPing).(*mumblepb.Ping)
	}
	return s
}

// SelfSignedCert makes a throwaway self-signed client certificate (ECDSA
// P-256) with this common name.
func SelfSignedCert(cn string) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 64))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

// CertHash is Mumble's identity for a certificate: the hex SHA-1 of its DER
// (UserState.hash).
func CertHash(cert tls.Certificate) string {
	sum := sha1.Sum(cert.Certificate[0])
	return hex.EncodeToString(sum[:])
}
