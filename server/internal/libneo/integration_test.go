package libneo

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/config"
	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The facade against a real in-process server (neotest) and a neoclient
// peer that runs the same E2EE state machine as the web client.

// liveSink records decoded events and voice frames, signing with key.
type liveSink struct {
	key  *ecdsa.PrivateKey
	sign atomic.Int32 // 0 ok, 1 garbage signature, 2 error

	mu     sync.Mutex
	events []any // *lnpb.Status, *pb.ServerMessage, *lnpb.Stats, *lnpb.BlobEvent, *lnpb.Log, *lnpb.CameraEvent
	voice  []VoiceFrame
	notify chan struct{}

	// While holdOn, Event blocks on STATS until hold is closed.
	hold     chan struct{}
	holdOn   atomic.Bool
	inStats  atomic.Int32
	inflight atomic.Int32
}

func newLiveSink(t *testing.T) *liveSink {
	key, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return &liveSink{key: key, notify: make(chan struct{}, 1), hold: make(chan struct{})}
}

func (s *liveSink) poke() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *liveSink) Event(kind int32, payload []byte) {
	s.inflight.Add(1)
	defer s.inflight.Add(-1)
	var m proto.Message
	switch kind {
	case EventStatus:
		m = &lnpb.Status{}
	case EventServerMessage:
		m = &pb.ServerMessage{}
	case EventStats:
		m = &lnpb.Stats{}
		if s.holdOn.Load() {
			s.inStats.Add(1)
			<-s.hold
			s.inStats.Add(-1)
		}
	case EventBlob:
		m = &lnpb.BlobEvent{}
	case EventLog:
		m = &lnpb.Log{}
	case EventCamera:
		m = &lnpb.CameraEvent{}
	default:
		panic(fmt.Sprintf("event kind %d", kind))
	}
	if err := proto.Unmarshal(payload, m); err != nil {
		panic(err)
	}
	s.mu.Lock()
	s.events = append(s.events, m)
	s.mu.Unlock()
	s.poke()
}

func (s *liveSink) Voice(f *VoiceFrame) {
	s.inflight.Add(1)
	defer s.inflight.Add(-1)
	cp := *f
	cp.Opus = append([]byte(nil), f.Opus...)
	if f.Pos != nil {
		p := *f.Pos
		cp.Pos = &p
	}
	s.mu.Lock()
	s.voice = append(s.voice, cp)
	s.mu.Unlock()
	s.poke()
}

func (s *liveSink) Sign(msg []byte) ([]byte, error) {
	switch s.sign.Load() {
	case 1:
		sig := make([]byte, 64)
		_, _ = rand.Read(sig)
		return sig, nil
	case 2:
		return nil, errors.New("keychain locked")
	}
	return identity.SignP1363(s.key, msg)
}

func (s *liveSink) spki(t *testing.T) []byte {
	b, err := identity.MarshalPublicKey(&s.key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// await waits for an event at or after *from matching pred, and moves
// *from past it.
func await[T proto.Message](t *testing.T, s *liveSink, from *int, within time.Duration, pred func(T) bool) T {
	t.Helper()
	deadline := time.After(within)
	for {
		s.mu.Lock()
		evs := s.events
		s.mu.Unlock()
		for i := *from; i < len(evs); i++ {
			if v, ok := evs[i].(T); ok && pred(v) {
				*from = i + 1
				return v
			}
		}
		select {
		case <-s.notify:
		case <-deadline:
			var zero T
			t.Fatalf("no %T within %s; statuses: %s", zero, within, s.statuses())
			return zero
		}
	}
}

func (s *liveSink) statuses() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	for _, e := range s.events {
		if st, ok := e.(*lnpb.Status); ok {
			fmt.Fprintf(&b, "[%s #%d %s %q] ", st.Phase, st.Attempt, st.ErrorCode, st.Error)
		}
	}
	return b.String()
}

func (s *liveSink) count(pred func(any) bool) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, e := range s.events {
		if pred(e) {
			n++
		}
	}
	return n
}

func phase(p lnpb.Phase) func(*lnpb.Status) bool {
	return func(st *lnpb.Status) bool { return st.Phase == p }
}

// awaitVoice waits for a voice frame from sender matching pred.
func (s *liveSink) awaitVoice(t *testing.T, sender uint32, within time.Duration, pred func(VoiceFrame) bool) VoiceFrame {
	t.Helper()
	deadline := time.After(within)
	for {
		s.mu.Lock()
		for _, f := range s.voice {
			if f.Sender == sender && pred(f) {
				s.mu.Unlock()
				return f
			}
		}
		n := len(s.voice)
		s.mu.Unlock()
		select {
		case <-s.notify:
		case <-deadline:
			t.Fatalf("no matching voice from session %d within %s (%d frames in all)", sender, within, n)
		}
	}
}

type harness struct {
	t    *testing.T
	srv  *neotest.Server
	c    *Client
	sink *liveSink
	opts *lnpb.ConnectOptions
	ev   int // event cursor
}

// newHarness makes a libneo client for srv (not connected yet). The
// certificate is trusted by its pin only: the roots are empty.
func newHarness(t *testing.T, srv *neotest.Server, name string) *harness {
	t.Helper()
	sink := newLiveSink(t)
	cfg, _ := proto.Marshal(&lnpb.ClientConfig{
		ClientVersion: "test", Os: "macOS test", IdentitySpki: sink.spki(t),
		Capabilities: []string{capScreenShare},
	})
	c, err := NewClient(cfg, sink)
	if err != nil {
		t.Fatal(err)
	}
	c.knobs = knobs{
		rootCAs:    x509.NewCertPool(),
		relayDelay: 2 * time.Second,
		backoff:    func(int) time.Duration { return 100 * time.Millisecond },
		statsEvery: 200 * time.Millisecond,
	}
	t.Cleanup(func() {
		c.Disconnect()
		c.Close()
	})
	h := &harness{t: t, srv: srv, c: c, sink: sink}
	h.opts = &lnpb.ConnectOptions{
		Address: srv.Addr, Username: name, E2Ee: true, AutoReconnect: true,
		PinnedCertSha256: [][]byte{srv.RelayCertHashes[0][:]},
	}
	return h
}

func (h *harness) connect() {
	h.t.Helper()
	b, _ := proto.Marshal(h.opts)
	if rc := h.c.Connect(b); rc != OK {
		h.t.Fatalf("Connect: %d", rc)
	}
}

// connected connects and waits for CONNECTED.
func (h *harness) connected() *lnpb.Status {
	h.t.Helper()
	h.connect()
	return h.awaitConnected()
}

func (h *harness) awaitConnected() *lnpb.Status {
	h.t.Helper()
	st := await(h.t, h.sink, &h.ev, 20*time.Second, func(st *lnpb.Status) bool {
		if st.Phase == lnpb.Phase_PHASE_FAILED {
			h.t.Fatalf("failed: %s %q", st.ErrorCode, st.Error)
		}
		return st.Phase == lnpb.Phase_PHASE_CONNECTED
	})
	return st
}

func (h *harness) failed() *lnpb.Status {
	h.t.Helper()
	return await(h.t, h.sink, &h.ev, 20*time.Second, func(st *lnpb.Status) bool {
		if st.Phase == lnpb.Phase_PHASE_CONNECTED {
			h.t.Fatalf("connected, want a failure")
		}
		return st.Phase == lnpb.Phase_PHASE_FAILED
	})
}

func (h *harness) send(body proto.Message) int64 {
	h.t.Helper()
	cm, err := neoclient.WrapClient(0, body)
	if err != nil {
		h.t.Fatal(err)
	}
	b, _ := proto.Marshal(cm)
	req := h.c.Send(b)
	if req <= 0 {
		h.t.Fatalf("Send: %d", req)
	}
	return req
}

// reply waits for the SERVER_MESSAGE carrying req.
func (h *harness) reply(req int64) *pb.ServerMessage {
	h.t.Helper()
	from := 0
	return await(h.t, h.sink, &from, 10*time.Second, func(sm *pb.ServerMessage) bool { return int64(sm.Req) == req })
}

func TestConnectQUIC(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.connect()
	from := 0
	// The phases in order, then the snapshot between HANDSHAKING and CONNECTED.
	for _, p := range []lnpb.Phase{lnpb.Phase_PHASE_CONNECTING, lnpb.Phase_PHASE_HANDSHAKING, lnpb.Phase_PHASE_SYNCING} {
		await(t, h.sink, &from, 10*time.Second, phase(p))
	}
	st := h.awaitConnected()
	if st.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC || st.FallbackReason != "" || st.Session == 0 || st.Attempt != 1 {
		t.Fatalf("status %v", st)
	}
	if st.Server.GetName() != "neotest" || st.Server.GetSessionProtocol() != wire.ProtoMajor || st.Server.GetConfig() == nil || !st.Server.GetHasRelay() {
		t.Fatalf("server info %v", st.Server)
	}
	sync := 0
	await(t, h.sink, &sync, time.Second, func(sm *pb.ServerMessage) bool { return sm.GetServerSync() != nil })
	if sync > h.ev {
		t.Fatal("ServerSync came after CONNECTED")
	}
	// (RTTs on loopback round to 0 ms.)
	stats := await(t, h.sink, &from, 5*time.Second, func(s *lnpb.Stats) bool { return s.BytesReceived > 0 })
	if stats.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC || stats.ConnectedUs == 0 {
		t.Fatalf("stats %v", stats)
	}

	// The server sees the identity the app configured: the default client
	// name, its version and OS, no Origin and no screen-share-v2.
	us, ok := h.reply(h.send(&pb.UserStatsGet{})).Msg.(*pb.ServerMessage_UserStats)
	if !ok || us.UserStats.ClientName != DefaultClientName || us.UserStats.Os != "macOS test" ||
		us.UserStats.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC {
		t.Fatalf("UserStats %v", us)
	}
	if sess := srv.Manager(); sess == nil {
		t.Fatal("no manager")
	}

	// The app's own Ping gets its Pong; the core's pings stay inside.
	pong := h.reply(h.send(&pb.Ping{ClientTimeUs: 7}))
	if pong.GetPong().GetClientTimeUs() != 7 {
		t.Fatalf("pong %v", pong)
	}
	if n := h.sink.count(func(e any) bool { sm, ok := e.(*pb.ServerMessage); return ok && sm.GetPong() != nil }); n != 1 {
		t.Fatalf("%d Pongs forwarded, want only the app's", n)
	}

	if rc := h.c.Disconnect(); rc != OK {
		t.Fatalf("disconnect %d", rc)
	}
	await(t, h.sink, &h.ev, 5*time.Second, phase(lnpb.Phase_PHASE_IDLE))
	if h.c.Send(mustMarshal(t, &pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{}}})) != ErrState {
		t.Fatal("send after disconnect")
	}
}

// opusPacket is a fake Opus packet that passes the recipients' TOC check
// (docs/e2ee.md: one 20 ms packet): 0x78 is config 15 (hybrid fullband,
// 20 ms), code 0 (one frame).
func opusPacket(s string) []byte { return append([]byte{0x78}, s...) }

func mustMarshal(t *testing.T, m proto.Message) []byte {
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestConnectRelayForced(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.opts.Transport = lnpb.Transport_TRANSPORT_RELAY
	st := h.connected()
	if st.Transport != pb.SessionTransport_SESSION_TRANSPORT_RELAY || !strings.Contains(st.FallbackReason, "forced") {
		t.Fatalf("status %v", st)
	}
	us := h.reply(h.send(&pb.UserStatsGet{})).GetUserStats()
	if us.GetTransport() != pb.SessionTransport_SESSION_TRANSPORT_RELAY {
		t.Fatalf("server sees %v", us.GetTransport())
	}
}

func TestConnectQUICForced(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.opts.Transport = lnpb.Transport_TRANSPORT_QUIC
	if st := h.connected(); st.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC {
		t.Fatalf("status %v", st)
	}
}

// Auto with QUIC unreachable (the info's WebTransport URL points at a
// closed UDP port): the relay takes over at once, with the reason.
func TestAutoFallsBackToRelay(t *testing.T) {
	srv := neotest.Start(t, neotest.Options{Configure: func(c *config.Config) {
		c.PublicURL = "https://127.0.0.1:1"
	}})
	h := newHarness(t, srv, "alice")
	st := h.connected()
	if st.Transport != pb.SessionTransport_SESSION_TRANSPORT_RELAY || !strings.Contains(st.FallbackReason, "QUIC") {
		t.Fatalf("status %v", st)
	}
}

func TestReconnectAfterServerRestart(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	first := h.connected()
	srv.Restart(t)
	rec := await(t, h.sink, &h.ev, 20*time.Second, phase(lnpb.Phase_PHASE_RECONNECTING))
	if rec.Fatal || rec.RetryInMs == 0 || rec.Error == "" || rec.Attempt != 2 {
		t.Fatalf("reconnecting %v", rec)
	}
	st := h.awaitConnected()
	if st.Attempt < 2 || st.Session == 0 {
		t.Fatalf("reconnected %v (first %v)", st, first)
	}
	// The new session works.
	if pong := h.reply(h.send(&pb.Ping{ClientTimeUs: 9})); pong.GetPong() == nil {
		t.Fatal("no pong after reconnect")
	}
}

// The admin bootstrap token registers the identity as an admin on the first
// join, and is not sent again on a reconnect (the server would refuse a
// spent token).
func TestAdminTokenSpentOnce(t *testing.T) {
	srv := neotest.Start(t)
	tok := srv.BootstrapToken()
	if tok == "" {
		t.Fatal("no bootstrap token armed")
	}
	h := newHarness(t, srv, "boss")
	h.opts.AdminToken = tok
	h.connected()
	if srv.BootstrapToken() != "" {
		t.Fatal("token still pending after the join")
	}
	if h.reply(h.send(&pb.UserListGet{})).GetUserList() == nil {
		t.Fatal("not admin: UserListGet refused")
	}
	srv.Restart(t)
	await(t, h.sink, &h.ev, 20*time.Second, phase(lnpb.Phase_PHASE_RECONNECTING))
	h.awaitConnected()
	if h.reply(h.send(&pb.UserListGet{})).GetUserList() == nil {
		t.Fatal("not admin after the reconnect")
	}
}

func TestRetryNowSkipsTheWait(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.c.knobs.backoff = func(int) time.Duration { return time.Hour }
	h.connected()
	srv.Restart(t)
	await(t, h.sink, &h.ev, 20*time.Second, phase(lnpb.Phase_PHASE_RECONNECTING))
	if rc := h.c.RetryNow(); rc != OK {
		t.Fatalf("RetryNow: %d", rc)
	}
	h.awaitConnected()
	if rc := h.c.RetryNow(); rc != ErrState {
		t.Fatalf("RetryNow while connected: %d", rc)
	}
}

func TestFatalWrongPassword(t *testing.T) {
	srv := neotest.Start(t, neotest.Options{Configure: func(c *config.Config) { c.ServerPassword = "secret" }})
	h := newHarness(t, srv, "alice")
	h.opts.Password = "nope"
	h.connect()
	st := h.failed()
	if !st.Fatal || st.ErrorCode != "wrong-password" || st.CloseCode != 103 {
		t.Fatalf("status %v", st)
	}
	h.opts.Password = "secret"
	h.connected()
}

// A fatal close after the sync is not retried: another device with the
// same identity replaces the session.
func TestFatalSessionReplaced(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.connected()
	srv.Client(t, "alice", neoclient.Options{Key: h.sink.key})
	st := h.failed()
	if !st.Fatal || st.ErrorCode != "session-replaced" || st.CloseCode != 204 {
		t.Fatalf("status %v", st)
	}
	time.Sleep(300 * time.Millisecond)
	if n := h.sink.count(func(e any) bool { s, ok := e.(*lnpb.Status); return ok && s.Phase == lnpb.Phase_PHASE_CONNECTING }); n != 1 {
		t.Fatalf("%d attempts, want no retry", n)
	}
}

// Before the first sync a retriable failure is not retried either: the join
// screen shows it.
func TestFirstAttemptFailureIsNotRetried(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.opts.Address = "127.0.0.1:1"
	h.connect()
	st := h.failed()
	if st.Fatal || st.ErrorCode != "unreachable" {
		t.Fatalf("status %v", st)
	}
	_ = srv
}

func TestTOFU(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	want := srv.RelayCertHashes[0]

	h.opts.PinnedCertSha256 = nil
	h.connect()
	st := h.failed()
	uc := st.UntrustedCert
	if !st.Fatal || st.ErrorCode != "untrusted-cert" || uc == nil || !bytes.Equal(uc.Sha256, want[:]) || uc.PinMismatch {
		t.Fatalf("no pin: %v", st)
	}
	if sum := sha256.Sum256(uc.Der); sum != want || uc.Reason == "" || uc.NotAfterUnix == 0 {
		t.Fatalf("certificate details %v", uc)
	}

	other := sha256.Sum256([]byte("another certificate"))
	h.opts.PinnedCertSha256 = [][]byte{other[:]}
	h.connect()
	if st := h.failed(); st.UntrustedCert == nil || !st.UntrustedCert.PinMismatch {
		t.Fatalf("wrong pin: %v", st)
	}

	// The relay is checked the same way.
	h.opts.Transport = lnpb.Transport_TRANSPORT_RELAY
	h.opts.PinnedCertSha256 = [][]byte{uc.Sha256}
	if st := h.connected(); st.Transport != pb.SessionTransport_SESSION_TRANSPORT_RELAY {
		t.Fatalf("pinned relay: %v", st)
	}
	h.opts.Transport = lnpb.Transport_TRANSPORT_AUTO
	if st := h.connected(); st.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC {
		t.Fatalf("pinned: %v", st)
	}
}

func TestWrongSignatureRejected(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.sink.sign.Store(1)
	h.connect()
	st := h.failed()
	if !st.Fatal || st.ErrorCode != "identity-rejected" || st.CloseCode != 107 {
		t.Fatalf("garbage signature: %v", st)
	}
	h.sink.sign.Store(2)
	h.connect()
	if st := h.failed(); !st.Fatal || st.ErrorCode != "sign-failed" || !strings.Contains(st.Error, "keychain locked") {
		t.Fatalf("sign error: %v", st)
	}
}

func TestBlobPutGet(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.connected()
	data := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte("not really a png "), 26000)...) // 442 kB: several chunks
	sum := sha256.Sum256(data)
	put, _ := proto.Marshal(&lnpb.BlobPut{Purpose: pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, Mime: "image/png"})
	id := h.c.BlobPut(put, data)
	if id <= 0 {
		t.Fatalf("BlobPut: %d", id)
	}
	from := 0
	done := await(t, h.sink, &from, 10*time.Second, func(e *lnpb.BlobEvent) bool {
		return e.Id == id && (e.GetDone() != nil || e.GetError() != nil)
	})
	if done.GetError() != nil || !bytes.Equal(done.Hash, sum[:]) || done.Size != uint64(len(data)) {
		t.Fatalf("put: %v", done)
	}
	if n := h.sink.count(func(e any) bool { b, ok := e.(*lnpb.BlobEvent); return ok && b.Id == id && b.GetProgress() != nil }); n < 2 {
		t.Fatalf("%d progress events", n)
	}

	gid := h.c.BlobGet(sum[:])
	from = 0
	hdr := await(t, h.sink, &from, 10*time.Second, func(e *lnpb.BlobEvent) bool { return e.Id == gid && e.GetHeader() != nil })
	if hdr.Mime != "image/png" || hdr.Size != uint64(len(data)) {
		t.Fatalf("header %v", hdr)
	}
	got := await(t, h.sink, &from, 10*time.Second, func(e *lnpb.BlobEvent) bool { return e.Id == gid && e.GetDone() != nil })
	if !bytes.Equal(got.GetDone().GetData(), data) {
		t.Fatal("downloaded bytes differ")
	}

	missing := sha256.Sum256([]byte("nothing"))
	mid := h.c.BlobGet(missing[:])
	from = 0
	e := await(t, h.sink, &from, 10*time.Second, func(e *lnpb.BlobEvent) bool { return e.Id == mid && e.GetError() != nil })
	if e.GetError().Code != pb.Code_CODE_NOT_FOUND || e.GetError().Cancelled {
		t.Fatalf("missing: %v", e)
	}

	// Many at once: all finish, never more than MaxBlobStreams in flight.
	var ids []int64
	for i := 0; i < 12; i++ {
		ids = append(ids, h.c.BlobGet(sum[:]))
	}
	for _, id := range ids {
		from = 0
		await(t, h.sink, &from, 20*time.Second, func(e *lnpb.BlobEvent) bool { return e.Id == id && e.GetDone() != nil })
	}
	if p := h.c.blobs.peak.Load(); p > MaxBlobStreams || p < 2 {
		t.Fatalf("peak %d transfers in flight", p)
	}

	// Cancelled: the last event says so.
	cid := h.c.BlobGet(sum[:])
	if rc := h.c.BlobCancel(cid); rc == OK {
		from = 0
		e := await(t, h.sink, &from, 10*time.Second, func(e *lnpb.BlobEvent) bool { return e.Id == cid && e.GetError() != nil })
		if !e.GetError().Cancelled {
			t.Fatalf("cancel: %v", e)
		}
	}
	if rc := h.c.BlobCancel(cid); rc != ErrInvalid {
		t.Fatalf("cancel of a finished transfer: %d", rc)
	}
}

func e2eePeer(t *testing.T, srv *neotest.Server, name string, relay bool) *neoclient.Client {
	o := neoclient.Options{E2ee: &e2eeclient.Options{}}
	if relay {
		return srv.RelayClient(t, name, o)
	}
	return srv.Client(t, name, o)
}

// sendUntil keeps sending frames (as the TX thread would, every 20 ms) until
// check passes; the first frames may meet NEO_ENOTSYNCED / NEO_EWAIT while
// keys settle.
func sendUntil(t *testing.T, c *Client, target uint8, pos *[3]float32, opus []byte, check func() bool) {
	t.Helper()
	var seq uint16
	flags := uint8(0)
	if pos != nil {
		flags = VoicePositional
	}
	deadline := time.Now().Add(15 * time.Second)
	rcs := map[int32]int{}
	for !check() {
		if time.Now().After(deadline) {
			var st any
			if s := c.sess.Load(); s != nil && s.e2ee != nil {
				st = s.e2ee.Stats()
			}
			t.Fatalf("the peer never decrypted our voice (results %v, e2ee %+v)", rcs, st)
		}
		rc := c.SendVoice(target, seq, flags, pos, opus)
		rcs[rc]++
		if rc != OK && rc != ErrWait && rc != ErrNotSynced {
			t.Fatalf("SendVoice: %d", rc)
		}
		seq += 2
		time.Sleep(20 * time.Millisecond)
	}
}

func TestE2EEVoiceBothWays(t *testing.T) {
	for _, relay := range []bool{false, true} {
		name := "quic"
		if relay {
			name = "relay"
		}
		t.Run(name, func(t *testing.T) {
			srv := neotest.Start(t)
			h := newHarness(t, srv, "alice")
			if relay {
				h.opts.Transport = lnpb.Transport_TRANSPORT_RELAY
			}
			alice := h.connected().Session
			bob := e2eePeer(t, srv, "bob", relay)
			opus := opusPacket("from alice")

			// Alice → Bob, decrypted by the web client's state machine; the
			// server relayed only ciphertext.
			sendUntil(t, h.c, 0, nil, opus, func() bool {
				for _, o := range bob.Decrypted(alice) {
					if bytes.Equal(o.Opus, opus) {
						return true
					}
				}
				return false
			})
			for _, f := range bob.Frames(alice) {
				if bytes.Contains(f.Body, opus) {
					t.Fatal("the server saw the plaintext")
				}
			}

			// Positional: the server keeps positions only between users
			// in the same positional (plugin) context.
			game := &pb.UserStateChange{PluginContext: []byte("game")}
			if r := h.reply(h.send(game)).GetResult(); r.GetCode() != pb.Code_CODE_OK {
				t.Fatalf("plugin context: %v", r)
			}
			if _, err := neoclient.Call[*pb.Result](t.Context(), bob, game); err != nil {
				t.Fatal(err)
			}
			pos := &[3]float32{1, 2, 3}
			sendUntil(t, h.c, 0, pos, opus, func() bool {
				for _, o := range bob.Decrypted(alice) {
					if o.Pos != nil && *o.Pos == *pos {
						return true
					}
				}
				return false
			})

			// Bob → Alice: on_voice gets the plaintext with its metadata.
			bobOpus := opusPacket("from bob")
			var seq uint16 = 100
			got := make(chan VoiceFrame, 1)
			go func() {
				got <- h.sink.awaitVoice(t, bob.Session(), 15*time.Second, func(f VoiceFrame) bool { return bytes.Equal(f.Opus, bobOpus) })
			}()
			stop := time.After(15 * time.Second)
		loop:
			for {
				select {
				case f := <-got:
					if f.Context != wire.ContextNormal || f.RecvMonoNs == 0 || f.Flags != 0 || f.Pos != nil || f.Seq%2 != 0 {
						t.Fatalf("frame %+v", f)
					}
					break loop
				case <-stop:
					t.Fatal("no voice from bob")
				default:
				}
				err := bob.SendEncrypted(0, seq, bobOpus, false, nil)
				if err != nil && !errors.Is(err, e2eeclient.ErrWait) && !errors.Is(err, e2eeclient.ErrNotSynced) {
					t.Fatal(err)
				}
				seq += 2
				time.Sleep(20 * time.Millisecond)
			}
			// A terminator, and a positional frame.
			for i := 0; i < 3; i++ {
				_ = bob.SendEncrypted(0, seq, nil, true, nil)
				seq += 2
			}
			h.sink.awaitVoice(t, bob.Session(), 5*time.Second, func(f VoiceFrame) bool { return f.Flags&VoiceTerminator != 0 && len(f.Opus) == 0 })
			for i := 0; i < 3; i++ {
				_ = bob.SendEncrypted(0, seq, bobOpus, false, &[3]float32{4, 5, 6})
				seq += 2
			}
			h.sink.awaitVoice(t, bob.Session(), 5*time.Second, func(f VoiceFrame) bool {
				return f.Flags&VoicePositional != 0 && f.Pos != nil && *f.Pos == [3]float32{4, 5, 6}
			})

			// E2EE-internal messages never reach the app.
			if n := h.sink.count(func(e any) bool {
				sm, ok := e.(*pb.ServerMessage)
				return ok && (sm.GetSenderKey() != nil || sm.GetKeyRequest() != nil)
			}); n != 0 {
				t.Fatalf("%d E2EE-internal messages forwarded", n)
			}
		})
	}
}

// A voice target sent through neo_send updates the E2EE audience at once:
// a whisper to Bob reaches him (and only him) decrypted.
func TestWhisperThroughVoiceTarget(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	alice := h.connected().Session
	bob := e2eePeer(t, srv, "bob", false)
	req := h.send(&pb.VoiceTargetSet{Id: 1, Targets: []*pb.VoiceTargetSet_Target{{Sessions: []uint32{bob.Session()}}}})
	if r := h.reply(req).GetResult(); r == nil || r.Code != pb.Code_CODE_OK {
		t.Fatalf("VoiceTargetSet result %v", r)
	}
	opus := opusPacket("whisper")
	sendUntil(t, h.c, 1, nil, opus, func() bool {
		for _, o := range bob.Decrypted(alice) {
			if bytes.Equal(o.Opus, opus) && o.Context == wire.ContextWhisper {
				return true
			}
		}
		return false
	})
}

// Voice to a target with no VoiceTargetSet yet is refused with NEO_EWAIT,
// not sealed for an empty audience (a key nobody holds: those frames would
// be sent and lost). Once the definition goes out, the frames reach Bob.
func TestVoiceToUndefinedTargetWaits(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	alice := h.connected().Session
	bob := e2eePeer(t, srv, "bob", false)
	opus := opusPacket("early")
	for i := range 5 {
		if rc := h.c.SendVoice(2, uint16(i*2), 0, nil, opus); rc != ErrWait {
			t.Fatalf("SendVoice to undefined target 2: %d, want ErrWait", rc)
		}
	}
	// Your channel and loopback need no definition.
	for _, target := range []uint8{0, 31} {
		if rc := h.c.SendVoice(target, 0, 0, nil, opus); rc != OK && rc != ErrWait {
			t.Fatalf("SendVoice to target %d: %d", target, rc)
		}
	}
	// Sent, not yet answered: the definition counts at once.
	h.send(&pb.VoiceTargetSet{Id: 2, Targets: []*pb.VoiceTargetSet_Target{{Sessions: []uint32{bob.Session()}}}})
	if rc := h.c.SendVoice(2, 10, 0, nil, opus); rc == ErrWait {
		// Only E2EE's own wait (the first key) may refuse it now; the
		// target is defined.
		if s := h.c.sess.Load(); !s.defined.has(2) {
			t.Fatal("target 2 not defined after its VoiceTargetSet")
		}
	}
	sendUntil(t, h.c, 2, nil, opus, func() bool {
		for _, o := range bob.Decrypted(alice) {
			if bytes.Equal(o.Opus, opus) && o.Context == wire.ContextWhisper {
				return true
			}
		}
		return false
	})
}

func TestTargetSet(t *testing.T) {
	var ts targetSet
	for _, id := range []uint8{0, 31} {
		if !ts.has(id) {
			t.Fatalf("target %d needs no definition", id)
		}
	}
	for id := uint8(1); id <= 30; id++ {
		if ts.has(id) {
			t.Fatalf("target %d defined before any VoiceTargetSet", id)
		}
	}
	ts.define(7)
	ts.define(0)  // ignored
	ts.define(31) // ignored
	ts.define(99) // ignored
	for id := uint8(1); id <= 30; id++ {
		if ts.has(id) != (id == 7) {
			t.Fatalf("target %d: has=%v", id, ts.has(id))
		}
	}
}

// neo_client_free (Disconnect then Close) waits for a callback in flight on
// a live connection, and nothing is delivered after it returns.
func TestFreeWaitsForCallbacksWhileConnected(t *testing.T) {
	srv := neotest.Start(t)
	h := newHarness(t, srv, "alice")
	h.connected()
	h.sink.holdOn.Store(true)
	deadline := time.Now().Add(5 * time.Second)
	for h.sink.inStats.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("no Stats event")
		}
		time.Sleep(5 * time.Millisecond)
	}
	freed := make(chan struct{})
	go func() {
		h.c.Disconnect()
		h.c.Close()
		close(freed)
	}()
	select {
	case <-freed:
		t.Fatal("free returned while a callback was in flight")
	case <-time.After(200 * time.Millisecond):
	}
	close(h.sink.hold)
	select {
	case <-freed:
	case <-time.After(10 * time.Second):
		t.Fatal("free never returned")
	}
	if n := h.sink.inflight.Load(); n != 0 {
		t.Fatalf("%d callbacks running after free", n)
	}
	h.sink.mu.Lock()
	n := len(h.sink.events)
	h.sink.mu.Unlock()
	time.Sleep(300 * time.Millisecond)
	h.sink.mu.Lock()
	defer h.sink.mu.Unlock()
	if len(h.sink.events) != n {
		t.Fatal("events delivered after free")
	}
}
