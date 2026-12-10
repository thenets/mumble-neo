package session

import (
	"bufio"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/ratelimit"
	"github.com/thenets/mumble-neo/server/internal/state"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Control flood limit for messages other than Ping, text
// (message_limit/burst) and plugin data (plugin_message_limit/burst).
const (
	controlRate  = 20
	controlBurst = 100
)

// Ping has its own generous bucket (clients ping every few seconds), so a
// Ping flood can neither fill the actor inbox nor starve other requests.
const (
	pingRate  = 5
	pingBurst = 20
)

// VoiceTargetSet forces a voice snapshot rebuild; its bucket is tight but
// lets a reconnecting client re-apply all 30 targets at once.
const (
	voiceTargetRate  = 2
	voiceTargetBurst = 32
)

// QueryUsers reads the store on the actor; its bucket keeps one session
// from monopolising it.
const (
	queryUsersRate  = 2
	queryUsersBurst = 10
)

// E2eeSenderKeys is limited by messages and by wrapped keys (entries):
// rekeying is lazy and coalesced to one key per stream per 100 ms, so a
// talking client stays far below this even in a busy channel
// (docs/e2ee.md section 7). The burst fits a reconnect that keys all 32
// streams at once; the rate bounds how many key frames one session can
// queue on another's control stream.
const (
	senderKeysRate        = 20
	senderKeysBurst       = 64
	senderKeyEntriesRate  = 2048
	senderKeyEntriesBurst = 8192
	keyRequestRate        = 5
	keyRequestBurst       = 20
)

// ScreenShareStart / Update / Stop / Watch share one bucket. CameraStart
// and CameraStop share another; CameraWatch (up to 64 cameras each, and
// sent again when a viewer's tiles change size) has its own.
const (
	screenShareRate  = 2
	screenShareBurst = 10
	cameraRate       = 2
	cameraBurst      = 10
	cameraWatchRate  = 5
	cameraWatchBurst = 20
)

// ServerStatusGet: the status window asks every 1-2 s; the server samples
// once a second.
const (
	serverStatusRate  = 2
	serverStatusBurst = 5
)

// maxBatch bounds how many queued bytes the writer joins into one Write.
const maxBatch = 256 << 10

// fallbackQueue is the per-session 0x13 voice fallback queue (frames).
const fallbackQueue = 64

var errFallbackFull = errors.New("session: voice fallback queue full")

// Server 0x13 stream recovery: a failed stream is replaced after a backoff.
const (
	fallbackWriteTimeout = 2 * time.Second
	fallbackRetryMin     = 250 * time.Millisecond
	fallbackRetryMax     = 5 * time.Second
	fallbackHealthy      = 10 * time.Second
)

// conn is one session. It implements state.Conn.
type conn struct {
	m *Manager
	s transport.Session
	// logp is the session logger; serve swaps in one tagged with the session
	// id after admission while other goroutines may log (use logger()).
	logp atomic.Pointer[slog.Logger]
	ctx  context.Context

	ctrl transport.Stream
	out  chan []byte

	closeOnce sync.Once
	closeReq  chan struct{}
	closeCode wire.CloseCode
	closeMsg  string
	wdone     chan struct{}

	session  atomic.Uint32
	maxDgram atomic.Int64
	// screenShare: Hello.capabilities had screen-share-v2, so the
	// session's 0x04 streams and type-2 datagrams are accepted while the
	// server relays shares (shareOn).
	screenShare atomic.Bool
	// camera: Hello.capabilities had camera-v1, so the session's 0x05
	// streams are accepted while the server relays cameras (cameraOn).
	camera  atomic.Bool
	videoUp chan struct{} // open 0x04 and 0x05 streams (wire.MaxVideoUpStreams per layer)

	fbOnce sync.Once
	fbQ    chan []byte
	fbDown atomic.Bool // the 0x13 writer is backing off: drop frames

	dgRecv atomic.Uint32
	vstats voiceStats
	blobs  chan struct{}
	upQ    *uploadQuota
	sink   *sink

	// ctr counts the session's traffic for the status window (atomics).
	ctr      *monitor.Counters
	slowOnce sync.Once
}

var _ state.Conn = (*conn)(nil)

func newConn(m *Manager, s transport.Session) *conn {
	c := &conn{
		m:        m,
		s:        s,
		ctx:      s.Context(),
		out:      make(chan []byte, m.opts.OutboundQueue),
		closeReq: make(chan struct{}),
		wdone:    make(chan struct{}),
		blobs:    make(chan struct{}, wire.MaxBlobStreams),
		videoUp:  make(chan struct{}, 2*wire.MaxVideoUpStreams*wire.MaxVideoLayers),
		upQ:      newUploadQuota(m.Config()),
		fbQ:      make(chan []byte, fallbackQueue),
		ctr:      &monitor.Counters{},
	}
	c.logp.Store(m.log.With("remote", s.RemoteAddr().String()))
	c.sink = &sink{c: c}
	return c
}

func (c *conn) logger() *slog.Logger { return c.logp.Load() }

// --- state.Conn ------------------------------------------------------------

// Send implements state.Conn: it never blocks.
func (c *conn) Send(frame []byte) bool {
	select {
	case <-c.closeReq:
		return true // closing: drop silently
	default:
	}
	select {
	case c.out <- frame:
		return true
	default:
		c.slowOnce.Do(func() { c.m.mon.Events.SlowConsumer.Add(1) })
		return false
	}
}

// Voice implements state.Conn.
func (c *conn) Voice() voice.Sink { return c.sink }

// Video implements state.Conn.
func (c *conn) Video() video.Sink { return c.sink }

// Stats implements state.Conn.
func (c *conn) Stats() state.ConnStats {
	lost, rate := c.vstats.snapshot(time.Now())
	return state.ConnStats{DatagramsRecv: c.dgRecv.Load(), DatagramsLost: lost, RTT: c.s.RTT(), BytesPerSec: rate}
}

// Close implements state.Conn: the writer flushes what is queued, lingers
// briefly so the client reads it, then closes the session with code.
func (c *conn) Close(code wire.CloseCode, msg string) {
	c.closeOnce.Do(func() {
		c.closeCode, c.closeMsg = code, msg
		close(c.closeReq)
	})
}

// --- writer ------------------------------------------------------------------

func (c *conn) writer() {
	defer close(c.wdone)
	var batch []byte
	write := func(deadline time.Duration) bool {
		if len(batch) == 0 {
			return true
		}
		_ = c.ctrl.SetWriteDeadline(time.Now().Add(deadline))
		c.ctr.Out(monitor.KindControl, len(batch))
		_, err := c.ctrl.Write(batch)
		batch = batch[:0]
		if err != nil {
			c.logger().Debug("session: control write failed", "err", err)
			return false
		}
		return true
	}
	collect := func() {
		for len(batch) < maxBatch {
			select {
			case f := <-c.out:
				batch = append(batch, f...)
			default:
				return
			}
		}
	}
	for {
		select {
		case f := <-c.out:
			batch = append(batch[:0], f...)
			collect()
			if !write(10 * time.Second) {
				c.Close(wire.CloseInternal, "control stream write failed")
				c.finishClose(false)
				return
			}
		case <-c.closeReq:
			for {
				collect()
				if len(batch) == 0 || !write(time.Second) {
					break
				}
			}
			c.finishClose(true)
			return
		case <-c.ctx.Done():
			return
		}
	}
}

// finishClose closes the session with the requested code, after lingering
// (up to rejectLinger, or until the client closes) when frames were flushed.
func (c *conn) finishClose(linger bool) {
	if linger {
		t := time.NewTimer(rejectLinger)
		select {
		case <-t.C:
		case <-c.ctx.Done():
		}
		t.Stop()
	}
	_ = c.s.CloseWithError(c.closeCode, c.closeMsg)
}

// --- lifecycle -----------------------------------------------------------------

func (c *conn) serve() {
	start := time.Now()
	actx, cancel := context.WithTimeout(c.ctx, c.m.opts.HelloTimeout)
	kind, str, err := c.s.AcceptStream(actx)
	cancel()
	if err != nil {
		_ = c.s.CloseWithError(wire.RejectCode(pb.RejectReason_REJECT_REASON_AUTH_TIMEOUT), "no control stream")
		return
	}
	if kind != wire.StreamControl {
		str.CancelRead(transport.StreamCodeBadKind)
		str.CancelWrite(transport.StreamCodeBadKind)
		_ = c.s.CloseWithError(wire.CloseProtocolError, "the first stream must be the control stream")
		return
	}
	c.ctrl = str
	go c.writer()
	defer func() {
		// Whatever happened, the session ends here.
		c.Close(wire.CloseNormal, "")
		<-c.wdone
		_ = c.s.CloseWithError(c.closeCode, c.closeMsg)
	}()

	r := wire.NewReader(countReader{str, c.ctr, monitor.KindControl})
	sess, hello, ok := c.handshake(r, start)
	if !ok {
		return
	}
	c.session.Store(uint32(sess))
	defer c.m.mon.Register(uint32(sess), c.ctr, sessionTransport(c.s))()
	c.m.admitted.Add(1)
	defer c.m.admitted.Add(-1)
	if c.m.opts.Authenticated != nil {
		c.m.opts.Authenticated(c.s)
	}
	c.logp.Store(c.logger().With("session", sess))
	_ = hello

	go c.readDatagrams(sess)
	go c.acceptUni(sess)
	go c.acceptBidi(sess)
	reason, msg := c.readControl(r, sess)
	c.leave(sess, reason, msg)
}

// leave tells the actor the session is gone.
func (c *conn) leave(sess model.SessionID, reason pb.RemoveReason, msg string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = c.m.actor.Submit(ctx, &state.Leave{Session: sess, Reason: reason, Message: msg})
}

func isTimeout(err error) bool {
	if err == nil {
		return false
	}
	var ne net.Error
	return errors.Is(err, os.ErrDeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout())
}

// rejectWith sends Reject and closes with 100+reason.
func (c *conn) rejectWith(rj *pb.Reject) {
	if frame, err := wire.EncodeFrame(&pb.ServerMessage{Msg: &pb.ServerMessage_Reject{Reject: rj}}); err == nil {
		c.Send(frame)
	}
	c.Close(wire.RejectCode(rj.Reason), rj.Message)
}

// handshake runs Hello -> ServerHello -> Authenticate -> Join.
func (c *conn) handshake(r *wire.Reader, start time.Time) (model.SessionID, *pb.Hello, bool) {
	timeout := func() {
		c.rejectWith(&pb.Reject{Reason: pb.RejectReason_REJECT_REASON_AUTH_TIMEOUT, Message: "handshake timed out"})
	}
	readMsg := func(deadline time.Time) (*pb.ClientMessage, bool) {
		_ = c.ctrl.SetReadDeadline(deadline)
		var m pb.ClientMessage
		if err := r.Read(&m); err != nil {
			switch {
			case isTimeout(err):
				timeout()
			case errors.Is(err, wire.ErrFrameTooLarge):
				c.Close(wire.CloseFrameTooLarge, "control frame too large")
			default:
				c.Close(wire.CloseNormal, "")
			}
			return nil, false
		}
		return &m, true
	}

	m, ok := readMsg(start.Add(c.m.opts.HelloTimeout))
	if !ok {
		return 0, nil, false
	}
	hello := m.GetHello()
	if hello == nil {
		c.Close(wire.CloseProtocolError, "expected Hello")
		return 0, nil, false
	}
	if hello.ProtoMajor != wire.ProtoMajor {
		c.rejectWith(&pb.Reject{Reason: pb.RejectReason_REJECT_REASON_WRONG_VERSION,
			Message: fmt.Sprintf("protocol %d is not supported (server speaks %d)", hello.ProtoMajor, wire.ProtoMajor)})
		return 0, nil, false
	}
	n := int64(hello.MaxDatagramSize)
	if n > wire.MaxVoiceDatagram {
		n = wire.MaxVoiceDatagram
	}
	c.maxDgram.Store(n)
	c.screenShare.Store(slices.Contains(hello.Capabilities, wire.CapScreenShare))
	c.camera.Store(slices.Contains(hello.Capabilities, wire.CapCamera))

	challenge := make([]byte, identity.ChallengeSize)
	_, _ = rand.Read(challenge)
	sh := &pb.ServerMessage{Msg: &pb.ServerMessage_ServerHello{ServerHello: &pb.ServerHello{
		ProtoMajor:       wire.ProtoMajor,
		ServerVersion:    c.m.opts.Version,
		Challenge:        challenge,
		ServerId:         c.m.serverID,
		PasswordRequired: c.m.Config().ServerPassword != "",
	}}}
	frame, err := wire.EncodeFrame(sh)
	if err != nil || !c.Send(frame) {
		c.Close(wire.CloseInternal, "could not send ServerHello")
		return 0, nil, false
	}

	m, ok = readMsg(time.Now().Add(c.m.opts.AuthTimeout))
	if !ok {
		return 0, nil, false
	}
	auth := m.GetAuthenticate()
	if auth == nil {
		c.Close(wire.CloseProtocolError, "expected Authenticate")
		return 0, nil, false
	}
	_ = c.ctrl.SetReadDeadline(time.Time{})
	badSig := func(why string) (model.SessionID, *pb.Hello, bool) {
		c.logger().Debug("session: bad signature", "why", why)
		c.m.mon.Events.AuthFailed.Add(1)
		c.rejectWith(&pb.Reject{Reason: pb.RejectReason_REJECT_REASON_BAD_SIGNATURE, Message: "identity verification failed"})
		return 0, nil, false
	}
	if auth.KeyType != pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256 {
		return badSig("key type")
	}
	norm := identity.NormalizeAuthority(c.s.Authority())
	if err := identity.Verify(auth.PublicKeySpki, identity.Transcript(norm, challenge, c.m.serverID), auth.Signature); err != nil {
		raw := c.s.Authority()
		if raw == norm || identity.Verify(auth.PublicKeySpki, identity.Transcript(raw, challenge, c.m.serverID), auth.Signature) != nil {
			return badSig(err.Error())
		}
	}
	// The end-to-end encryption agreement key (docs/e2ee.md section 2.1):
	// required, there is no unencrypted client.
	ek := auth.GetE2EeKey()
	if ek == nil {
		return badSig("no e2ee key")
	}
	if err := e2ee.VerifyAgreementKey(auth.PublicKeySpki, c.m.serverID, ek.DhPublic, ek.Signature); err != nil {
		return badSig("e2ee key: " + err.Error())
	}

	done := make(chan state.JoinResult, 1)
	join := &state.Join{
		Conn:        c,
		Hello:       hello,
		Auth:        auth,
		Fingerprint: identity.Fingerprint(auth.PublicKeySpki),
		PublicKey:   auth.PublicKeySpki,
		E2eeKey: &pb.E2EeKey{
			DhPublic:     slices.Clone(ek.DhPublic),
			Signature:    slices.Clone(ek.Signature),
			IdentitySpki: slices.Clone(auth.PublicKeySpki),
		},
		Addr:      c.s.RemoteAddr().Addr().Unmap(),
		Bridged:   transport.IsBridged(c.s),
		Transport: sessionTransport(c.s),
		Done:      done,
	}
	if err := c.m.actor.Submit(c.ctx, join); err != nil {
		c.Close(wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN), "server shutting down")
		return 0, nil, false
	}
	var res state.JoinResult
	select {
	case res = <-done:
	case <-c.ctx.Done():
		// The actor may still admit us; the Leave below undoes it.
		go func() {
			if r := <-done; r.Session != 0 {
				c.leave(r.Session, pb.RemoveReason_REMOVE_REASON_LEFT, "")
			}
		}()
		return 0, nil, false
	case <-c.m.actor.Done():
		return 0, nil, false
	}
	switch {
	case res.Reject != nil:
		c.countReject(res.Reject.Reason)
		c.rejectWith(res.Reject)
		return 0, nil, false
	case res.Err != nil:
		c.logger().Error("session: join failed", "err", res.Err)
		c.Close(wire.CloseInternal, "internal error")
		return 0, nil, false
	}
	return res.Session, hello, true
}

// readControl reads requests until the stream ends; it returns why.
func (c *conn) readControl(r *wire.Reader, sess model.SessionID) (pb.RemoveReason, string) {
	cfg := c.m.Config()
	text := ratelimit.New(float64(cfg.MessageLimit), int(cfg.MessageBurst))
	plugin := ratelimit.New(float64(cfg.PluginMessageLimit), int(cfg.PluginMessageBurst))
	flood := ratelimit.New(controlRate, controlBurst)
	ping := ratelimit.New(pingRate, pingBurst)
	targets := ratelimit.New(voiceTargetRate, voiceTargetBurst)
	queries := ratelimit.New(queryUsersRate, queryUsersBurst)
	shares := ratelimit.New(screenShareRate, screenShareBurst)
	cameras := ratelimit.New(cameraRate, cameraBurst)
	cameraWatch := ratelimit.New(cameraWatchRate, cameraWatchBurst)
	senderKeys := ratelimit.New(senderKeysRate, senderKeysBurst)
	senderKeyEntries := ratelimit.New(senderKeyEntriesRate, senderKeyEntriesBurst)
	keyRequests := ratelimit.New(keyRequestRate, keyRequestBurst)
	status := ratelimit.New(serverStatusRate, serverStatusBurst)
	for {
		m := &pb.ClientMessage{}
		if err := r.Read(m); err != nil {
			switch {
			case errors.Is(err, wire.ErrFrameTooLarge):
				c.Close(wire.CloseFrameTooLarge, "control frame too large")
				return pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR, "control frame too large"
			// Before the context check: a QUIC idle timeout also ends the
			// session context, which must not turn it into LEFT.
			case isTimeout(err) || isTimeout(context.Cause(c.ctx)):
				return pb.RemoveReason_REMOVE_REASON_TIMEOUT, "connection timed out"
			case errors.Is(err, io.EOF) || c.ctx.Err() != nil:
				return pb.RemoveReason_REMOVE_REASON_LEFT, ""
			case errors.Is(err, io.ErrUnexpectedEOF):
				return pb.RemoveReason_REMOVE_REASON_LEFT, ""
			default:
				if c.ctx.Err() == nil && isDecodeError(err) {
					c.Close(wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR), "malformed control message")
					return pb.RemoveReason_REMOVE_REASON_PROTOCOL_ERROR, "malformed control message"
				}
				return pb.RemoveReason_REMOVE_REASON_LEFT, ""
			}
		}
		now := time.Now()
		var b *ratelimit.Bucket
		entries := 0 // E2eeSenderKeys: wrapped keys to charge once the message is allowed
		switch msg := m.Msg.(type) {
		case *pb.ClientMessage_Ping:
			b = ping
		case *pb.ClientMessage_VoiceTarget:
			b = targets
		case *pb.ClientMessage_QueryUsers:
			b = queries
		case *pb.ClientMessage_ScreenShareStart, *pb.ClientMessage_ScreenShareUpdate,
			*pb.ClientMessage_ScreenShareStop, *pb.ClientMessage_ScreenShareWatch:
			b = shares
		case *pb.ClientMessage_CameraStart, *pb.ClientMessage_CameraStop:
			b = cameras
		case *pb.ClientMessage_CameraWatch:
			b = cameraWatch
		case *pb.ClientMessage_Text:
			// An admin may change the text limits while we run
			// (ServerConfigSet): the bucket keeps its tokens.
			if cur := c.m.Config(); cur != cfg {
				cfg = cur
				text.SetLimit(now, float64(cfg.MessageLimit), int(cfg.MessageBurst))
			}
			b = text
		case *pb.ClientMessage_PluginData:
			b = plugin
		case *pb.ClientMessage_SenderKeys:
			b = senderKeys
			// More entries than a message may carry is refused by the
			// handler, not charged here.
			if n := len(msg.SenderKeys.GetEntries()); n <= senderKeyEntriesBurst {
				entries = n
			}
		case *pb.ClientMessage_KeyRequest:
			b = keyRequests
		case *pb.ClientMessage_ServerStatusGet:
			b = status
		default:
			b = flood
		}
		// The entries are charged only for a message its own bucket let through.
		if (b != nil && !b.Allow(now)) || (entries > 0 && !senderKeyEntries.AllowN(now, entries)) {
			c.m.mon.Events.RateLimited.Add(1)
			if m.Req != 0 {
				res := &pb.ServerMessage{Req: m.Req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{
					Code: pb.Code_CODE_RATE_LIMITED, Message: "rate limited",
				}}}
				if frame, err := wire.EncodeFrame(res); err == nil {
					c.Send(frame)
				}
			}
			continue
		}
		if err := c.m.actor.Submit(c.ctx, &state.Request{Session: sess, Msg: m}); err != nil {
			return pb.RemoveReason_REMOVE_REASON_LEFT, ""
		}
	}
}

// isDecodeError reports whether err came from protobuf decoding (as opposed
// to the stream ending or being reset).
func isDecodeError(err error) bool {
	return strings.Contains(err.Error(), "proto:")
}

// --- datagrams and voice ---------------------------------------------------------

func (c *conn) readDatagrams(sess model.SessionID) {
	for {
		b, err := c.s.ReceiveDatagram(c.ctx)
		if err != nil {
			return
		}
		if len(b) == 0 {
			continue
		}
		switch b[0] >> 4 {
		case wire.TypePing:
			c.ctr.DatagramIn(monitor.KindControl, len(b))
			if len(b) == wire.PingSize {
				_ = c.s.SendDatagram(b)
			}
		case wire.TypeVoice:
			c.dgRecv.Add(1)
			c.ctr.DatagramIn(monitor.KindVoice, len(b))
			c.vstats.datagram(b, time.Now())
			c.tap(sess, b, c.voiceErr(c.m.router.Route(sess, b)))
		case wire.TypeShareAudio:
			c.ctr.DatagramIn(monitor.KindShareAudio, len(b))
			if c.shareOn() {
				c.tap(sess, b, c.m.video.RouteShareAudio(sess, b))
			}
		}
	}
}

// routeBody routes one body read off the 0x03 fallback stream by its type:
// voice to the router, share audio to the video relay.
func (c *conn) routeBody(sess model.SessionID, body []byte) {
	if body[0]>>4 == wire.TypeShareAudio {
		c.ctr.In(monitor.KindShareAudio, len(body))
		if c.shareOn() {
			c.tap(sess, body, c.m.video.RouteShareAudio(sess, body))
		}
		return
	}
	c.ctr.In(monitor.KindVoice, len(body))
	c.vstats.bytes(len(body), time.Now())
	c.tap(sess, body, c.voiceErr(c.m.router.Route(sess, body)))
}

// voiceErr counts voice the router refused for -max-bandwidth (the status
// window's probe) and returns err.
func (c *conn) voiceErr(err error) error {
	if err != nil && errors.Is(err, voice.ErrBandwidth) {
		c.m.mon.Events.VoiceOverBandwidth.Add(1)
	}
	return err
}

// countReject counts a refused join for the status window's probes.
func (c *conn) countReject(r pb.RejectReason) {
	switch r {
	case pb.RejectReason_REJECT_REASON_BANNED:
		c.m.mon.Events.Banned.Add(1)
	case pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD, pb.RejectReason_REJECT_REASON_BAD_SIGNATURE,
		pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE, pb.RejectReason_REJECT_REASON_REGISTERED_ONLY:
		c.m.mon.Events.AuthFailed.Add(1)
	}
}

// tap hands a body the router or the share audio relay accepted to
// Options.VoiceTap (a test hook: what the server relays).
func (c *conn) tap(sess model.SessionID, body []byte, err error) {
	if err == nil && c.m.opts.VoiceTap != nil {
		c.m.opts.VoiceTap(sess, body)
	}
}

// shareOn: the session may send screen share video and audio (it has the
// capability and the server relays shares; an admin may turn that off).
func (c *conn) shareOn() bool { return c.screenShare.Load() && c.m.Config().ScreenShare }

// cameraOn: the session may send camera video (it has the capability and
// the server relays cameras; an admin may turn that off).
func (c *conn) cameraOn() bool { return c.camera.Load() && c.m.Config().Camera }

// serveVideoUp hands a 0x04 (screen) or 0x05 (camera) stream to the relay:
// refused (0x13) without the kind's capability or with the kind off,
// refused (StreamCodeRefused) beyond 2 * wire.MaxVideoUpStreams *
// wire.MaxVideoLayers open at once, both kinds together (the relay checks
// the per-layer bound once it has read the header).
func (c *conn) serveVideoUp(sess model.SessionID, kind video.Kind, rs transport.ReceiveStream) {
	on := c.shareOn()
	if kind == video.KindCamera {
		on = c.cameraOn()
	}
	if !on {
		rs.CancelRead(transport.StreamErrorCode(wire.VideoResetEnded))
		return
	}
	select {
	case c.videoUp <- struct{}{}:
	default:
		rs.CancelRead(transport.StreamCodeRefused)
		return
	}
	go func() {
		defer func() { <-c.videoUp }()
		c.m.video.ServeUp(sess, kind, &countRecv{rs, c.ctr, videoKind(kind)})
	}()
}

// acceptUni serves the client's uni streams. 0x04 video streams go to the
// relay (serveVideoUp). 0x03 voice fallback streams carry voice and share
// audio bodies; at most one is read at a time: a new one replaces (stops)
// the previous, so a client can recover from a stream it gave up on.
func (c *conn) acceptUni(sess model.SessionID) {
	var (
		mu  sync.Mutex
		cur transport.ReceiveStream
	)
	for {
		kind, rs, err := c.s.AcceptUniStream(c.ctx)
		if err != nil {
			return
		}
		if kind == wire.StreamVideoUp || kind == wire.StreamCameraUp {
			vk := video.KindScreen
			if kind == wire.StreamCameraUp {
				vk = video.KindCamera
			}
			c.serveVideoUp(sess, vk, rs)
			continue
		}
		if kind != wire.StreamVoiceUp {
			rs.CancelRead(transport.StreamCodeBadKind)
			continue
		}
		mu.Lock()
		if cur != nil {
			cur.CancelRead(transport.StreamCodeReplaced)
		}
		cur = rs
		mu.Unlock()
		go func() {
			defer func() {
				mu.Lock()
				if cur == rs {
					cur = nil
				}
				mu.Unlock()
			}()
			r := bufio.NewReader(rs)
			buf := make([]byte, 0, 1500)
			for {
				body, err := wire.ReadVoiceStreamBody(r, buf)
				if err != nil {
					mu.Lock()
					replaced := cur != rs
					mu.Unlock()
					if !errors.Is(err, io.EOF) && c.ctx.Err() == nil && !replaced {
						rs.CancelRead(transport.StreamCodeBadKind)
					}
					return
				}
				buf = body[:0]
				c.routeBody(sess, body)
			}
		}()
	}
}

func (c *conn) acceptBidi(sess model.SessionID) {
	for {
		kind, str, err := c.s.AcceptStream(c.ctx)
		if err != nil {
			return
		}
		switch kind {
		case wire.StreamControl:
			str.CancelRead(transport.StreamCodeBadKind)
			str.CancelWrite(transport.StreamCodeBadKind)
			c.Close(wire.CloseProtocolError, "second control stream")
			return
		case wire.StreamBlobGet, wire.StreamBlobPut:
			select {
			case c.blobs <- struct{}{}:
			default:
				str.CancelRead(transport.StreamCodeRefused)
				str.CancelWrite(transport.StreamCodeRefused)
				continue
			}
			str := &countStream{str, c.ctr}
			go func() {
				defer func() { <-c.blobs }()
				c.m.opts.Blobs.ServeBlob(c.ctx, &BlobStream{
					Kind: kind, Stream: str, Reader: wire.NewReader(str), Session: sess, Manager: c.m, quota: c.upQ,
				})
			}()
		default:
			str.CancelRead(transport.StreamCodeBadKind)
			str.CancelWrite(transport.StreamCodeBadKind)
		}
	}
}

// sink implements voice.Sink for one session.
type sink struct{ c *conn }

var _ voice.Sink = (*sink)(nil)

// SendDatagram implements voice.Sink.
func (k *sink) SendDatagram(b []byte) error {
	err := k.c.s.SendDatagram(b)
	if err != nil {
		k.c.ctr.Dropped()
	} else {
		k.c.ctr.DatagramOut(frameKind(b), len(b))
	}
	if errors.Is(err, transport.ErrDatagramTooLarge) {
		return fmt.Errorf("%w (%w)", voice.ErrDatagramTooLarge, err)
	}
	return err
}

// MaxDatagramSize implements voice.Sink.
func (k *sink) MaxDatagramSize() int { return int(k.c.maxDgram.Load()) }

var _ video.Sink = (*sink)(nil)

// OpenVideoStream implements video.Sink: a new 0x14 (screen) or 0x15
// (camera) stream.
func (k *sink) OpenVideoStream(kind video.Kind) (transport.SendStream, error) {
	sk := wire.StreamVideoDown
	if kind == video.KindCamera {
		sk = wire.StreamCameraDown
	}
	s, err := k.c.s.OpenUniStream(sk)
	if err != nil {
		return nil, err
	}
	return &countSend{s, k.c.ctr, videoKind(kind)}, nil
}

// RTT is the session's least round trip (its smoothed one when the
// transport cannot tell; 0: unknown): the video relay's bandwidth estimator
// waits two of them into a backlog before it measures. Not the smoothed
// one on QUIC: a full bottleneck queue inflates it, and the wait then
// outlasted the backlog.
func (k *sink) RTT() time.Duration {
	if m, ok := k.c.s.(interface{ MinRTT() time.Duration }); ok {
		if r := m.MinRTT(); r > 0 {
			return r
		}
	}
	return k.c.s.RTT()
}

// SendFallback implements voice.Sink: it queues b for the lazily opened 0x13
// stream and never blocks. While the writer backs off after a failed
// stream, frames are dropped.
func (k *sink) SendFallback(b []byte) error {
	c := k.c
	if c.fbDown.Load() {
		c.ctr.Dropped()
		return errFallbackFull
	}
	c.fbOnce.Do(func() { go c.fallbackWriter() })
	select {
	case c.fbQ <- wire.AppendVoiceStreamBody(nil, b):
		c.ctr.FrameOut(frameKind(b), len(b))
		return nil
	default:
		c.ctr.Dropped()
		return errFallbackFull
	}
}

// fallbackWriter owns the server's 0x13 stream for the whole session. It
// opens one when a frame is queued; when opening or writing fails (an error,
// the client stopping the stream, or a missed write deadline) it resets that
// stream, drops what is queued, waits a backoff (doubling from
// fallbackRetryMin to fallbackRetryMax, back to the minimum after a stream
// that lived fallbackHealthy) and opens a fresh stream for the next frame.
func (c *conn) fallbackWriter() {
	backoff := fallbackRetryMin
	for {
		var first []byte
		select {
		case <-c.ctx.Done():
			return
		case first = <-c.fbQ:
		}
		opened := time.Now()
		err := c.runFallback(first)
		if c.ctx.Err() != nil {
			return
		}
		c.logger().Debug("session: voice fallback stream failed; reopening", "err", err, "backoff", backoff)
		if time.Since(opened) >= fallbackHealthy {
			backoff = fallbackRetryMin
		}
		c.fbDown.Store(true)
		c.dropFallbackQueue()
		t := time.NewTimer(backoff)
		select {
		case <-c.ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		c.dropFallbackQueue()
		c.fbDown.Store(false)
		backoff = min(2*backoff, fallbackRetryMax)
	}
}

func (c *conn) dropFallbackQueue() {
	for {
		select {
		case <-c.fbQ:
		default:
			return
		}
	}
}

// runFallback opens a 0x13 stream, writes first and every later queued frame
// to it, and returns the error that ended it (nil when the session ended).
func (c *conn) runFallback(first []byte) error {
	out, err := c.s.OpenUniStream(wire.StreamVoiceDown)
	if err != nil {
		return err
	}
	batch := append([]byte(nil), first...)
	for {
	drain:
		for len(batch) < 64<<10 {
			select {
			case f := <-c.fbQ:
				batch = append(batch, f...)
			default:
				break drain
			}
		}
		_ = out.SetWriteDeadline(time.Now().Add(fallbackWriteTimeout))
		if _, err := out.Write(batch); err != nil {
			out.CancelWrite(transport.StreamCodeReplaced)
			return err
		}
		select {
		case <-c.ctx.Done():
			_ = out.Close()
			return nil
		case f := <-c.fbQ:
			batch = append(batch[:0], f...)
		}
	}
}

// sessionTransport is how s reaches the server, for UserStats.transport.
func sessionTransport(s transport.Session) pb.SessionTransport {
	switch transport.KindOf(s) {
	case transport.KindQUIC:
		return pb.SessionTransport_SESSION_TRANSPORT_QUIC
	case transport.KindRelay:
		return pb.SessionTransport_SESSION_TRANSPORT_RELAY
	case transport.KindClassic:
		return pb.SessionTransport_SESSION_TRANSPORT_CLASSIC
	}
	return pb.SessionTransport_SESSION_TRANSPORT_UNSPECIFIED
}
