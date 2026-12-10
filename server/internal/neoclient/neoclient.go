package neoclient

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Options configures a client.
type Options struct {
	// Name is Authenticate.username.
	Name     string
	Password string
	// Key is the identity; nil generates a fresh P-256 key.
	Key *ecdsa.PrivateKey
	// CertHashes pin the server's QUIC certificate (from /api/v1/info), the
	// way a browser's serverCertificateHashes does: the leaf's SHA-256 must
	// match one of them, and, as in Chrome, the certificate must be ECDSA
	// and valid for at most 14 days.
	CertHashes [][32]byte
	// RootCAs verifies a CA-issued certificate when CertHashes is empty
	// (nil = system roots).
	RootCAs *x509.CertPool
	// RelayCertHashes pin the relay's HTTPS (TCP) certificate: the leaf's
	// SHA-256 must match one of them. That certificate is not the QUIC one
	// (a development server's is self-signed and long-lived, which a
	// browser has the user accept to load the page at all), so CertHashes
	// do not cover it. Empty = verify it against RootCAs (or the system
	// roots) and the host name, like any HTTPS server.
	RelayCertHashes [][32]byte
	// InsecureSkipVerify accepts any certificate. Tooling only.
	InsecureSkipVerify bool

	Tokens     []string
	AdminToken string
	LinkCode   string
	// Origin is sent as the CONNECT (or relay upgrade) Origin header ("" =
	// none, like a non-browser client).
	Origin string
	// RelayHeader adds request headers to a relay (wss://) dial, e.g. the
	// X-Forwarded-For a reverse proxy would add.
	RelayHeader http.Header
	// NoDatagrams advertises max_datagram_size 0 so voice uses the fallback
	// streams in both directions.
	NoDatagrams bool

	// Authority overrides the authority signed into the transcript (default:
	// the URL's host:port exactly as dialled). Tests use it to prove the
	// server checks it.
	Authority string
	// ProtoMajor overrides Hello.proto_major (0 = wire.ProtoMajor).
	ProtoMajor    uint32
	ClientName    string // default "neoclient"
	ClientVersion string
	OS            string
	Capabilities  []string
	// ScreenShare advertises the screen-share-v2 capability (added to
	// Capabilities): the server then accepts this client's screen shares
	// and may send it video (0x14) and share audio (datagram type 2).
	ScreenShare bool
	// Camera advertises the camera-v1 capability (added to Capabilities):
	// the server then accepts this client's camera and may send it camera
	// video (0x15).
	Camera bool

	// HandshakeTimeout bounds Dial when ctx has no deadline (default 15 s).
	HandshakeTimeout time.Duration
	// RequestTimeout bounds Request when ctx has no deadline (default 10 s).
	RequestTimeout time.Duration
	// IdleTimeout / KeepAlive are the QUIC parameters (defaults 30 s / 10 s,
	// as the browser and server use).
	IdleTimeout time.Duration
	KeepAlive   time.Duration
	// StreamReceiveWindow, when set, caps QUIC's per-stream receive window
	// (initial and maximum), so a slow reader pushes back on the server
	// sooner (screen sharing congestion tests).
	StreamReceiveWindow uint64

	// ProbeID names this client in the voiceprobe frames SendProbe/StartAudio
	// produce, so a receiver can tell whose bytes arrived.
	ProbeID byte
	// E2eeKey, when set, replaces the agreement key announcement sent in
	// Authenticate (given the one neoclient made), so a test can send a
	// missing or forged one.
	E2eeKey func(serverID []byte, made *pb.E2EeKey) *pb.E2EeKey
	// E2ee, when set, runs the client side of end-to-end encrypted audio
	// (internal/e2ee/client) on this session, as the web client does: its
	// agreement key is the one announced, it sees every ServerMessage,
	// sends its key messages on the control stream, and opens every voice
	// frame received (see Decrypted, SendEncrypted). Send and NewReq are
	// filled in by neoclient. AgreementKey is then nil: the key stays inside
	// the e2ee client.
	E2ee *e2eeclient.Options

	// AllowViolations stops Join's cleanup from failing the test on a
	// protocol contract violation (see Client.Violations).
	AllowViolations bool
	// Logf, when set, receives a line per notable event.
	Logf func(format string, args ...any)
}

// ErrClosed is returned by waits and sends on a closed client. Use
// Client.CloseErr for why it closed.
var ErrClosed = errors.New("neoclient: session closed")

// RejectError is a handshake the server refused.
type RejectError struct {
	// Reject is the server's message; nil when only the close code arrived
	// (the session closed before the Reject frame could be read).
	Reject *pb.Reject
	// Reason is Reject.reason, or derived from the close code.
	Reason pb.RejectReason
	// Code is the session close code (0 if not observed).
	Code wire.CloseCode
}

func (e *RejectError) Error() string {
	msg := ""
	if e.Reject != nil && e.Reject.Message != "" {
		msg = ": " + e.Reject.Message
	}
	return fmt.Sprintf("neoclient: rejected %s (close %d)%s", e.Reason, e.Code, msg)
}

// HTTPError is a CONNECT the server answered with a non-2xx status (403
// Origin, 429 rate, 503 unauthenticated cap).
type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("neoclient: CONNECT answered %d", e.Status) }

// CloseError describes how a session ended.
type CloseError struct {
	Code    wire.CloseCode
	Message string
	// Remote is true when the server closed it.
	Remote bool
	// Err is the underlying error (e.g. a QUIC idle timeout, where Code is
	// meaningless).
	Err error
}

func (e *CloseError) Error() string {
	if e.Err != nil && !e.isSession() {
		return "neoclient: session ended: " + e.Err.Error()
	}
	who := "locally"
	if e.Remote {
		who = "by server"
	}
	return fmt.Sprintf("neoclient: session closed %s with %s %q", who, e.Code, e.Message)
}

func (e *CloseError) isSession() bool {
	var se *webtransport.SessionError
	return errors.As(e.Err, &se)
}

func (e *CloseError) Unwrap() error { return e.Err }

// IdleTimeout reports whether the QUIC connection (or the relay) timed out:
// nothing arrived for the idle period, e.g. after netimpair's Cut.
func (e *CloseError) IdleTimeout() bool {
	var it *quic.IdleTimeoutError
	return errors.As(e.Err, &it)
}

// ResultError is a request answered with a non-OK Result.
type ResultError struct{ Result *pb.Result }

func (e *ResultError) Error() string {
	r := e.Result
	s := fmt.Sprintf("neoclient: %s", r.Code)
	if r.Permission != 0 {
		s += fmt.Sprintf(" (permission 0x%x in channel %d)", r.Permission, r.ChannelId)
	}
	if r.Message != "" {
		s += ": " + r.Message
	}
	return s
}

// CodeOf returns the Code of a *ResultError (CODE_OK for nil, -1 for other
// errors).
func CodeOf(err error) pb.Code {
	if err == nil {
		return pb.Code_CODE_OK
	}
	var re *ResultError
	if errors.As(err, &re) {
		return re.Result.Code
	}
	return -1
}

// logged is one received control message.
type logged struct {
	msg *pb.ServerMessage
	at  time.Time
}

// Client is one connected client: a WebTransport session that completed the
// handshake and initial sync.
type Client struct {
	opts      Options
	url       string
	authority string
	key       *ecdsa.PrivateKey
	spki      []byte
	// dh is this connection's end-to-end encryption agreement key
	// (docs/e2ee.md section 2.1), announced in Authenticate.
	dh       *ecdh.PrivateKey
	fp       model.Fingerprint
	serverID []byte

	dialer *webtransport.Dialer // nil over the relay
	sess   conn
	ctrl   biStream
	ctrlR  *wire.Reader
	wmu    sync.Mutex // serialises control writes

	vmu       sync.Mutex // guards voiceUp and voiceDown
	voiceUp   sendStream
	voiceDown map[recvStream]struct{} // open 0x13 streams

	reqSeq atomic.Uint32

	mu         sync.Mutex
	changed    chan struct{} // closed and replaced on every change
	log        []logged
	state      *State
	violations []string
	pending    map[uint32]chan *pb.ServerMessage
	audio      map[uint32]*senderLog
	video      []*VideoGOP
	shareAudio []ShareAudioFrame
	badVoice   int
	pings      map[uint64]chan struct{}
	closed     bool
	closeErr   *CloseError
	done       chan struct{}

	wg sync.WaitGroup

	counters struct {
		dgramSent, streamSent, dgramRecv, streamRecv, dgramDropped atomic.Uint64
	}
	probe probeSender

	// e2ee is the end-to-end encryption state machine (Options.E2ee);
	// plain the frames it opened, by sender (guarded by mu).
	e2ee  *e2eeclient.Client
	plain map[uint32][]e2eeclient.Opened
}

// Dial connects to a session URL, completes the handshake and waits for
// ServerSync. ctx bounds only the dial and handshake. An https:// URL
// (https://host:port/neo/v1) is a WebTransport session; a wss:// URL
// (wss://host:port/neo/v1/ws) is the WebSocket relay fallback, with the
// same behaviour above the transport.
func Dial(ctx context.Context, rawURL string, opts Options) (*Client, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	if opts.HandshakeTimeout == 0 {
		opts.HandshakeTimeout = 15 * time.Second
	}
	if opts.RequestTimeout == 0 {
		opts.RequestTimeout = 10 * time.Second
	}
	if opts.IdleTimeout == 0 {
		opts.IdleTimeout = 30 * time.Second
	}
	if opts.KeepAlive == 0 {
		opts.KeepAlive = 10 * time.Second
	}
	if opts.KeepAlive >= opts.IdleTimeout {
		opts.KeepAlive = opts.IdleTimeout / 3
	}
	if opts.ClientName == "" {
		opts.ClientName = "neoclient"
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, opts.HandshakeTimeout)
		defer cancel()
	}

	c := &Client{
		opts:      opts,
		url:       rawURL,
		authority: u.Host,
		key:       opts.Key,
		changed:   make(chan struct{}),
		state:     newState(),
		pending:   map[uint32]chan *pb.ServerMessage{},
		audio:     map[uint32]*senderLog{},
		pings:     map[uint64]chan struct{}{},
		done:      make(chan struct{}),
	}
	if opts.Authority != "" {
		c.authority = opts.Authority
	}
	if c.key == nil {
		if c.key, err = identity.GenerateKey(); err != nil {
			return nil, err
		}
	}
	if c.spki, err = identity.MarshalPublicKey(&c.key.PublicKey); err != nil {
		return nil, err
	}
	c.fp = identity.Fingerprint(c.spki)
	if opts.E2ee != nil {
		eo := *opts.E2ee
		eo.Send, eo.NewReq = c.writeFrame, c.nextReq
		if eo.Logf == nil {
			eo.Logf = c.logf
		}
		c.e2ee = e2eeclient.New(eo)
		c.plain = map[uint32][]e2eeclient.Opened{}
	}

	var sess conn
	if u.Scheme == "wss" {
		sess, err = c.dialRelay(ctx, rawURL)
	} else {
		sess, err = c.dialQUIC(ctx, rawURL)
	}
	if err != nil {
		return nil, err
	}
	c.sess = sess

	// The watcher learns why the session ends; start it first so a Reject
	// closing the session is seen with its code.
	c.wg.Add(1)
	go c.watch()

	if err := c.handshake(ctx); err != nil {
		c.Close()
		return nil, err
	}

	c.wg.Add(2)
	go c.readControl()
	go c.readDatagrams()
	if c.e2ee != nil {
		c.wg.Add(1)
		go c.tickE2ee()
	}
	c.logf("joined as session %d (%s)", c.Session(), c.fp)
	return c, nil
}

func (c *Client) logf(format string, args ...any) {
	if c.opts.Logf != nil {
		c.opts.Logf("neoclient[%s]: "+format, append([]any{c.opts.Name}, args...)...)
	}
}

func (c *Client) tlsConfig() *tls.Config {
	conf := &tls.Config{RootCAs: c.opts.RootCAs, MinVersion: tls.VersionTLS13}
	switch {
	case c.opts.InsecureSkipVerify:
		conf.InsecureSkipVerify = true
	case len(c.opts.CertHashes) > 0:
		hashes := c.opts.CertHashes
		conf.InsecureSkipVerify = true // replaced by the pin check below
		conf.VerifyPeerCertificate = func(raw [][]byte, _ [][]*x509.Certificate) error {
			return verifyPinned(raw, hashes)
		}
	}
	return conf
}

// relayTLSConfig verifies the relay's HTTPS certificate: InsecureSkipVerify
// skips it, RelayCertHashes pin it, otherwise RootCAs (nil = the system
// pool) and the host name do, as a browser would.
func (c *Client) relayTLSConfig() *tls.Config {
	conf := &tls.Config{RootCAs: c.opts.RootCAs, MinVersion: tls.VersionTLS12}
	switch {
	case c.opts.InsecureSkipVerify:
		conf.InsecureSkipVerify = true
	case len(c.opts.RelayCertHashes) > 0:
		hashes := c.opts.RelayCertHashes
		conf.InsecureSkipVerify = true // replaced by the pin check below
		conf.VerifyPeerCertificate = func(raw [][]byte, _ [][]*x509.Certificate) error {
			return verifyRelayPinned(raw, hashes)
		}
	}
	return conf
}

// verifyRelayPinned checks the leaf's SHA-256 against hashes (no browser
// serverCertificateHashes rules: this is an ordinary HTTPS certificate).
func verifyRelayPinned(raw [][]byte, hashes [][32]byte) error {
	if len(raw) == 0 {
		return errors.New("neoclient: no relay certificate")
	}
	sum := sha256.Sum256(raw[0])
	for _, h := range hashes {
		if h == sum {
			return nil
		}
	}
	return fmt.Errorf("neoclient: relay certificate hash %x is not pinned", sum)
}

// verifyPinned applies the serverCertificateHashes rules browsers enforce.
func verifyPinned(raw [][]byte, hashes [][32]byte) error {
	if len(raw) == 0 {
		return errors.New("neoclient: no server certificate")
	}
	sum := sha256.Sum256(raw[0])
	matched := false
	for _, h := range hashes {
		if h == sum {
			matched = true
			break
		}
	}
	if !matched {
		return fmt.Errorf("neoclient: certificate hash %x is not pinned", sum)
	}
	cert, err := x509.ParseCertificate(raw[0])
	if err != nil {
		return err
	}
	if _, ok := cert.PublicKey.(*ecdsa.PublicKey); !ok {
		return errors.New("neoclient: pinned certificate must be ECDSA (browser rule)")
	}
	if cert.NotAfter.Sub(cert.NotBefore) > 14*24*time.Hour {
		return errors.New("neoclient: pinned certificate valid for more than 14 days (browser rule)")
	}
	now := time.Now()
	if now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
		return errors.New("neoclient: pinned certificate is not currently valid")
	}
	return nil
}

func (c *Client) handshake(ctx context.Context) error {
	ctrl, err := c.sess.OpenStreamSync(ctx)
	if err != nil {
		return c.handshakeErr(err)
	}
	c.ctrl = ctrl
	c.ctrlR = wire.NewReader(ctrl)
	if dl, ok := ctx.Deadline(); ok {
		_ = ctrl.SetDeadline(dl)
	}
	stop := context.AfterFunc(ctx, func() { _ = ctrl.SetDeadline(time.Now()) })
	defer stop()

	maxDgram := uint32(wire.MaxVoiceDatagram)
	if c.opts.NoDatagrams {
		maxDgram = 0
	}
	major := c.opts.ProtoMajor
	if major == 0 {
		major = wire.ProtoMajor
	}
	hello := &pb.ClientMessage{Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{
		ProtoMajor:      major,
		ClientName:      c.opts.ClientName,
		ClientVersion:   c.opts.ClientVersion,
		Os:              c.opts.OS,
		MaxDatagramSize: maxDgram,
		Capabilities:    c.capabilities(),
	}}}
	first, err := wire.AppendFrame([]byte{byte(wire.StreamControl)}, hello)
	if err != nil {
		return err
	}
	if _, err := ctrl.Write(first); err != nil {
		return c.handshakeErr(err)
	}

	sm, err := c.readOne()
	if err != nil {
		return err
	}
	sh := sm.GetServerHello()
	if sh == nil {
		return fmt.Errorf("neoclient: expected ServerHello, got %s", TypeName(sm))
	}
	tr := identity.Transcript(c.authority, sh.Challenge, sh.ServerId)
	sig, err := identity.SignP1363(c.key, tr)
	if err != nil {
		return err
	}
	c.serverID = slices.Clone(sh.ServerId)
	var ek *pb.E2EeKey
	if c.e2ee != nil {
		if ek, err = c.e2ee.Announce(c.key, c.spki, sh.ServerId); err != nil {
			return err
		}
	} else {
		if c.dh, err = ecdh.P256().GenerateKey(rand.Reader); err != nil {
			return err
		}
		ekSig, err := identity.SignP1363(c.key, e2ee.KeyTranscript(sh.ServerId, c.spki, c.dh.PublicKey().Bytes()))
		if err != nil {
			return err
		}
		ek = &pb.E2EeKey{DhPublic: c.dh.PublicKey().Bytes(), Signature: ekSig}
	}
	if c.opts.E2eeKey != nil {
		ek = c.opts.E2eeKey(sh.ServerId, ek)
	}
	auth := &pb.ClientMessage{Msg: &pb.ClientMessage_Authenticate{Authenticate: &pb.Authenticate{
		KeyType:             pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256,
		PublicKeySpki:       c.spki,
		Signature:           sig,
		Username:            c.opts.Name,
		ServerPassword:      c.opts.Password,
		Tokens:              c.opts.Tokens,
		AdminBootstrapToken: c.opts.AdminToken,
		KeyLinkCode:         c.opts.LinkCode,
		E2EeKey:             ek,
	}}}
	if err := c.writeFrame(auth); err != nil {
		return c.handshakeErr(err)
	}
	for {
		sm, err := c.readOne()
		if err != nil {
			return err
		}
		if sm.GetServerSync() != nil {
			break
		}
	}
	_ = ctrl.SetDeadline(time.Time{})
	return nil
}

func (c *Client) capabilities() []string {
	caps := slices.Clone(c.opts.Capabilities)
	if !slices.Contains(caps, wire.CapE2eeAudio) {
		caps = append(caps, wire.CapE2eeAudio)
	}
	if c.opts.ScreenShare && !slices.Contains(caps, wire.CapScreenShare) {
		caps = append(caps, wire.CapScreenShare)
	}
	if c.opts.Camera && !slices.Contains(caps, wire.CapCamera) {
		caps = append(caps, wire.CapCamera)
	}
	return caps
}

// readOne reads and records one handshake-phase message, turning Reject and
// a close into a *RejectError / *CloseError.
func (c *Client) readOne() (*pb.ServerMessage, error) {
	sm := &pb.ServerMessage{}
	if err := c.ctrlR.Read(sm); err != nil {
		return nil, c.handshakeErr(err)
	}
	c.record(sm)
	if rj := sm.GetReject(); rj != nil {
		re := &RejectError{Reject: rj, Reason: rj.Reason}
		// The close code follows the Reject; give it a moment to arrive.
		select {
		case <-c.done:
		case <-time.After(2 * time.Second):
		}
		if ce := c.CloseErr(); ce != nil && ce.Remote {
			re.Code = ce.Code
		}
		return nil, re
	}
	return sm, nil
}

// handshakeErr maps a stream error during the handshake: a session closed
// with 100+reason is a rejection even if the Reject frame was lost to the
// close.
func (c *Client) handshakeErr(err error) error {
	var se *webtransport.SessionError
	if errors.As(err, &se) && se.Remote {
		code := wire.CloseCode(se.ErrorCode)
		if r, ok := code.Reject(); ok {
			return &RejectError{Reason: r, Code: code}
		}
		return &CloseError{Code: code, Message: se.Message, Remote: true, Err: err}
	}
	select {
	case <-c.done:
		if ce := c.CloseErr(); ce != nil {
			if r, ok := ce.Code.Reject(); ok && ce.Remote {
				return &RejectError{Reason: r, Code: ce.Code}
			}
			return ce
		}
	case <-time.After(200 * time.Millisecond):
	}
	return fmt.Errorf("neoclient: handshake: %w", err)
}

// watch waits for the session to end and records why. It also serves the
// server's uni streams (0x13 voice fallback, 0x14 video).
func (c *Client) watch() {
	defer c.wg.Done()
	for {
		str, err := c.sess.AcceptUniStream(context.Background())
		if err != nil {
			c.markClosed(err)
			return
		}
		c.wg.Add(1)
		go c.readUni(str)
	}
}

func (c *Client) markClosed(err error) {
	ce := &CloseError{Err: err}
	var se *webtransport.SessionError
	if errors.As(err, &se) {
		ce.Code, ce.Message, ce.Remote = wire.CloseCode(se.ErrorCode), se.Message, se.Remote
	} else {
		ce.Remote = true
	}
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		if c.closeErr == nil {
			c.closeErr = ce
		}
		close(c.done)
		c.notifyLocked()
	}
	final := c.closeErr
	c.mu.Unlock()
	if final.Remote {
		c.logf("session ended: %v", final)
	}
}

// notifyLocked wakes every waiter. Callers hold c.mu.
func (c *Client) notifyLocked() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// record logs a server message, applies it to the mirror and resolves a
// pending request.
func (c *Client) record(sm *pb.ServerMessage) {
	// The e2ee client runs outside mu: it may write on the control stream.
	var released []e2eeclient.Opened
	if c.e2ee != nil {
		released = c.e2ee.Apply(sm)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, o := range released {
		c.plain[o.Sender] = append(c.plain[o.Sender], o)
	}
	c.log = append(c.log, logged{msg: sm, at: time.Now()})
	if v := c.state.apply(sm); v != "" {
		c.violations = append(c.violations, v)
		c.logf("contract violation: %s", v)
	}
	if sm.Req != 0 {
		if ch, ok := c.pending[sm.Req]; ok && isReply(sm) {
			delete(c.pending, sm.Req)
			ch <- sm
		}
	}
	c.notifyLocked()
}

// isReply reports whether sm can answer a request: a Result or a typed
// reply. Deltas caused by a request carry req 0.
func isReply(sm *pb.ServerMessage) bool { return !isDelta(sm) }

func (c *Client) readControl() {
	defer c.wg.Done()
	for {
		sm := &pb.ServerMessage{}
		if err := c.ctrlR.Read(sm); err != nil {
			if !errors.Is(err, io.EOF) {
				c.logf("control read: %v", err)
			}
			return
		}
		c.record(sm)
	}
}

// writeFrame writes one control frame.
func (c *Client) writeFrame(m *pb.ClientMessage) error {
	b, err := wire.EncodeFrame(m)
	if err != nil {
		return err
	}
	return c.writeRaw(b)
}

func (c *Client) writeRaw(b []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_, err := c.ctrl.Write(b)
	if err != nil && c.isClosed() {
		return ErrClosed
	}
	return err
}

// Send sends body (a ClientMessage member such as *pb.UserStateChange, or a
// whole *pb.ClientMessage) with a fresh req and returns the req without
// waiting for the reply.
func (c *Client) Send(body proto.Message) (uint32, error) {
	req := c.nextReq()
	cm, err := WrapClient(req, body)
	if err != nil {
		return 0, err
	}
	return req, c.writeFrame(cm)
}

// SendNoReply sends body with req 0 (no reply wanted).
func (c *Client) SendNoReply(body proto.Message) error {
	cm, err := WrapClient(0, body)
	if err != nil {
		return err
	}
	return c.writeFrame(cm)
}

// SendRaw writes bytes to the control stream unchanged: malformed or unknown
// frames for forward-compatibility and protocol-error tests.
func (c *Client) SendRaw(b []byte) error { return c.writeRaw(b) }

func (c *Client) nextReq() uint32 {
	for {
		if r := c.reqSeq.Add(1); r != 0 {
			return r
		}
	}
}

// Request sends body and waits for its reply: a typed reply or a Result.
// A Result with a non-OK code comes back as the reply *and* a *ResultError.
// ctx without a deadline gets Options.RequestTimeout.
func (c *Client) Request(ctx context.Context, body proto.Message) (*pb.ServerMessage, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.opts.RequestTimeout)
		defer cancel()
	}
	req := c.nextReq()
	cm, err := WrapClient(req, body)
	if err != nil {
		return nil, err
	}
	ch := make(chan *pb.ServerMessage, 1)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, ErrClosed
	}
	c.pending[req] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, req)
		c.mu.Unlock()
	}()
	if err := c.writeFrame(cm); err != nil {
		return nil, err
	}
	select {
	case sm := <-ch:
		if r := sm.GetResult(); r != nil && r.Code != pb.Code_CODE_OK {
			return sm, &ResultError{Result: r}
		}
		return sm, nil
	case <-c.done:
		// The reply may have been the last thing before the close.
		select {
		case sm := <-ch:
			return sm, nil
		default:
		}
		return nil, fmt.Errorf("%w: %v", ErrClosed, c.CloseErr())
	case <-ctx.Done():
		return nil, fmt.Errorf("neoclient: no reply to %s (req %d): %w",
			ClientBody(cm).ProtoReflect().Descriptor().Name(), req, ctx.Err())
	}
}

// Call is Request for a typed reply: it returns the reply body as T, or the
// Result as a *ResultError. Call[*pb.Result] returns an OK Result.
func Call[T proto.Message](ctx context.Context, c *Client, body proto.Message) (T, error) {
	var zero T
	sm, err := c.Request(ctx, body)
	if err != nil {
		return zero, err
	}
	v, ok := as[T](sm)
	if !ok {
		return zero, fmt.Errorf("neoclient: reply is %s, want %T", TypeName(sm), zero)
	}
	return v, nil
}

// Ping sends a control Ping and returns the Pong.
func (c *Client) Ping(ctx context.Context) (*pb.Pong, error) {
	return Call[*pb.Pong](ctx, c, &pb.Ping{ClientTimeUs: uint64(time.Now().UnixMicro())})
}

// Close tears the session down like a closing tab (close code 0) and waits
// for the client's goroutines.
func (c *Client) Close() {
	c.mu.Lock()
	if !c.closed && c.closeErr == nil {
		c.closeErr = &CloseError{Code: wire.CloseNormal}
	}
	c.mu.Unlock()
	c.probe.stop()
	if c.sess != nil {
		_ = c.sess.CloseWithError(0, "")
	}
	if c.dialer != nil {
		_ = c.dialer.Close()
	}
	c.wg.Wait()
}

// Closed is closed when the session has ended.
func (c *Client) Closed() <-chan struct{} { return c.done }

func (c *Client) isClosed() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// CloseErr says why the session ended (nil while it is open).
func (c *Client) CloseErr() *CloseError {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		return nil
	}
	return c.closeErr
}

// AwaitClose waits for the session to end and returns why.
func (c *Client) AwaitClose(within time.Duration) (*CloseError, error) {
	select {
	case <-c.done:
		return c.CloseErr(), nil
	case <-time.After(within):
		return nil, fmt.Errorf("neoclient: session still open after %s", within)
	}
}

// Fingerprint is this client's identity fingerprint.
func (c *Client) Fingerprint() model.Fingerprint { return c.fp }

// Key is this client's identity key (reuse it to reconnect as the same
// identity).
func (c *Client) Key() *ecdsa.PrivateKey { return c.key }

// SPKI is the DER public key sent in Authenticate.
func (c *Client) SPKI() []byte { return c.spki }

// AgreementKey is this connection's end-to-end encryption agreement key
// (docs/e2ee.md), for tests that encrypt and decrypt audio themselves.
func (c *Client) AgreementKey() *ecdh.PrivateKey { return c.dh }

// ServerID is ServerHello.server_id, which agreement key announcements bind.
func (c *Client) ServerID() []byte { return c.serverID }

// Session is our session id.
func (c *Client) Session() uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state.Session
}

// State returns a deep copy of the mirrored state.
func (c *Client) State() *State {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state.clone()
}

// Self returns a copy of our own UserState.
func (c *Client) Self() *pb.UserState {
	return c.User(c.Session())
}

// User returns a copy of a user's state, or nil.
func (c *Client) User(session uint32) *pb.UserState {
	c.mu.Lock()
	defer c.mu.Unlock()
	if u := c.state.Users[session]; u != nil {
		return proto.Clone(u).(*pb.UserState)
	}
	return nil
}

// UserNamed returns a copy of the user with that name, or nil.
func (c *Client) UserNamed(name string) *pb.UserState {
	c.mu.Lock()
	defer c.mu.Unlock()
	if u := c.state.UserNamed(name); u != nil {
		return proto.Clone(u).(*pb.UserState)
	}
	return nil
}

// Channel returns a copy of a channel's state, or nil.
func (c *Client) Channel(id uint32) *pb.ChannelState {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ch := c.state.Channels[id]; ch != nil {
		return proto.Clone(ch).(*pb.ChannelState)
	}
	return nil
}

// ChannelNamed returns a copy of the channel with that name, or nil.
func (c *Client) ChannelNamed(name string) *pb.ChannelState {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ch := c.state.ChannelNamed(name); ch != nil {
		return proto.Clone(ch).(*pb.ChannelState)
	}
	return nil
}

// Violations lists protocol contract violations seen so far (state_version
// not increasing, a delta for an unknown entity, children removed after
// parents, …).
func (c *Client) Violations() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.violations...)
}

// WaitState waits until pred holds on the live mirror. pred runs under the
// client's lock: it must not call back into the client or keep references.
func (c *Client) WaitState(within time.Duration, pred func(*State) bool) error {
	return c.waitFor(within, func() bool { return pred(c.state) })
}

// waitFor polls cond (under c.mu) on every change until it holds, the
// deadline passes or the session closes. On close it checks once more,
// because the awaited thing may be what closed it.
func (c *Client) waitFor(within time.Duration, cond func() bool) error {
	deadline := time.NewTimer(within)
	defer deadline.Stop()
	for {
		c.mu.Lock()
		ok := cond()
		ch := c.changed
		closed := c.closed
		c.mu.Unlock()
		if ok {
			return nil
		}
		if closed {
			return fmt.Errorf("%w: %v", ErrClosed, c.CloseErr())
		}
		select {
		case <-ch:
		case <-deadline.C:
			return errTimeout
		}
	}
}

var errTimeout = errors.New("neoclient: timed out")

// readerOf wraps a receive stream for the uvarint-framed voice bodies.
func readerOf(r io.Reader) *bufio.Reader { return bufio.NewReaderSize(r, 4096) }
