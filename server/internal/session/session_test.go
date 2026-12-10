package session_test

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

type testServer struct {
	url    string
	hashes [][32]byte
	m      *session.Manager
	rot    *certs.Rotating
	// bridgeNext makes the next accepted session a bridged one (as the
	// classic Mumble bridge's in-memory sessions are).
	bridgeNext atomic.Bool
}

// bridgedSession is a transport session that says it is bridged.
type bridgedSession struct{ transport.Session }

func (bridgedSession) Bridged() bool { return true }

func startServer(t *testing.T, tweak func(*config.Config, *session.Options)) *testServer {
	t.Helper()
	cfg := config.Default()
	cfg.DataDir = t.TempDir()
	cfg.AdminToken = "tok"
	opts := session.Options{
		Config: &cfg,
		Store:  memstore.New(),
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	if tweak != nil {
		tweak(&cfg, &opts)
	}
	m, err := session.Start(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	rot, err := certs.NewRotating(certs.RotatingOptions{Hosts: []string{"localhost", "127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	ts := &testServer{m: m, rot: rot, hashes: rot.Hashes()}
	var srv *transport.Server
	srv, err = transport.NewServer(transport.Options{
		TLSConfig: &tls.Config{GetCertificate: rot.GetCertificate},
		Handler: transport.HandlerFunc(func(s transport.Session) {
			if ts.bridgeNext.Swap(false) {
				s = bridgedSession{s}
			}
			m.ServeSession(s)
		}),
		CheckOrigin: func(string, *http.Request) bool { return true },
		HTTP:        http.NotFoundHandler(),
		// Every test client dials from 127.0.0.1: the per-IP limit out of the way.
		ConnectRate: 1e6, ConnectBurst: 1e6,
	})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}) // ephemeral port
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(conn) }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		<-done
		_ = m.Close()
		conn.Close()
	})
	port := conn.LocalAddr().(*net.UDPAddr).Port
	ts.url = "https://" + net.JoinHostPort("127.0.0.1", strconv.Itoa(port)) + transport.SessionPath
	return ts
}

// A transport session that implements transport.Bridged (the classic Mumble
// bridge's) is published as UserState.bridged; network sessions are not.
func TestBridgedSessionIsMarked(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	s.bridgeNext.Store(true)
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))

	us, err := alice.WaitUser("bob", 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !us.GetBridged() {
		t.Fatal("alice does not see bob as bridged")
	}
	if !bob.Self().GetBridged() {
		t.Fatal("bob's own state is not bridged")
	}
	if a := bob.UserNamed("alice"); a == nil || a.Bridged == nil || a.GetBridged() {
		t.Fatalf("bob's snapshot of alice: %v", a)
	}
}

func (s *testServer) opts(name string, probe byte) neoclient.Options {
	return neoclient.Options{Name: name, CertHashes: s.hashes, ProbeID: probe, Origin: "https://127.0.0.1"}
}

func ctxT(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// TestTwoClientsTalk is the end-to-end path: two clients join, see each
// other, exchange a text message and a voiceprobe datagram.
func TestTwoClientsTalk(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))

	if _, err := alice.WaitUser("bob", 5*time.Second); err != nil {
		t.Fatal(err)
	}
	if bob.UserNamed("alice") == nil {
		t.Fatal("bob's snapshot lacks alice")
	}
	if s.m.Sessions() != 2 {
		t.Fatalf("Sessions() = %d", s.m.Sessions())
	}

	if err := alice.Chat(ctxT(t), "hello bob"); err != nil {
		t.Fatal(err)
	}
	tm := bob.AwaitChat(t, "hello bob", 5*time.Second)
	if tm.Actor != alice.Session() {
		t.Fatalf("text actor %d, want %d", tm.Actor, alice.Session())
	}
	neoclient.ExpectNone[*pb.TextMessage](t, alice, 200*time.Millisecond, nil)

	// Voice: keep sending until bob hears alice's probe (the first frames
	// may race the voice snapshot publication).
	alice.StartAudio(wire.TargetNormal)
	f := bob.AwaitProbe(t, alice.Session(), 1, 5*time.Second)
	if f.Context != wire.ContextNormal {
		t.Fatalf("context %d", f.Context)
	}
	alice.StopAudio()

	// Loopback and deafen.
	if err := bob.SendProbe(wire.TargetLoopback); err != nil {
		t.Fatal(err)
	}
	if lf := bob.AwaitProbe(t, bob.Session(), 2, 5*time.Second); lf.Context != wire.ContextLoopback {
		t.Fatalf("loopback context %d", lf.Context)
	}

	// Leaving is seen by the other.
	bob.Close()
	if err := alice.WaitGone("bob", 5*time.Second); err != nil {
		t.Fatal(err)
	}
}

func TestFallbackStreams(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	o := s.opts("nodgram", 3)
	o.NoDatagrams = true
	a := neoclient.Join(t, s.url, o)
	b := neoclient.Join(t, s.url, s.opts("peer", 4))
	b.StartAudio(wire.TargetNormal)
	defer b.StopAudio()
	a.AwaitProbe(t, b.Session(), 4, 5*time.Second)
	a.StartAudio(wire.TargetNormal)
	defer a.StopAudio()
	b.AwaitProbe(t, a.Session(), 3, 5*time.Second)
}

// TestFallbackStreamReplacedByClient: a client may end its 0x03 stream
// (cleanly or with a reset) and open a new one; the server reads the new
// one.
func TestFallbackStreamReplacedByClient(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	o := s.opts("nodgram", 3)
	o.NoDatagrams = true
	a := neoclient.Join(t, s.url, o)
	b := neoclient.Join(t, s.url, s.opts("peer", 4))
	for _, abort := range []bool{false, true} {
		base := b.AudioCount(a.Session())
		if err := a.SendProbe(wire.TargetNormal); err != nil {
			t.Fatal(err)
		}
		if _, err := b.WaitNewAudio(a.Session(), base, 5*time.Second); err != nil {
			t.Fatalf("before replacing (abort=%v): %v", abort, err)
		}
		a.ReplaceVoiceStream(abort)
		base = b.AudioCount(a.Session())
		deadline := time.Now().Add(5 * time.Second)
		for b.AudioCount(a.Session()) == base {
			if time.Now().After(deadline) {
				t.Fatalf("no audio on the replacement 0x03 stream (abort=%v)", abort)
			}
			if err := a.SendProbe(wire.TargetNormal); err != nil {
				t.Fatal(err)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}

// TestFallbackStreamReopenedByServer: when a client stops reading the
// server's 0x13 stream, the server opens a new one instead of giving up on
// fallback delivery for the rest of the session.
func TestFallbackStreamReopenedByServer(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	o := s.opts("nodgram", 3)
	o.NoDatagrams = true
	a := neoclient.Join(t, s.url, o)
	b := neoclient.Join(t, s.url, s.opts("peer", 4))
	b.StartAudio(wire.TargetNormal)
	defer b.StopAudio()
	for round := 0; round < 2; round++ {
		a.AwaitProbe(t, b.Session(), 4, 5*time.Second)
		if n := a.CancelVoiceDown(); n == 0 {
			t.Fatalf("round %d: no 0x13 stream to cancel", round)
		}
		base := a.AudioCount(b.Session())
		if _, err := a.WaitNewAudio(b.Session(), base, 10*time.Second); err != nil {
			t.Fatalf("round %d: no audio after cancelling 0x13: %v", round, err)
		}
	}
}

func TestRejectAndClose(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, _ *session.Options) { c.ServerPassword = "pw" })
	rj := neoclient.JoinRejected(t, s.url, s.opts("x", 1))
	if rj.Reason != pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD || rj.Reject == nil ||
		rj.Code != wire.RejectCode(pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD) {
		t.Fatalf("reject %+v", rj)
	}
	o := s.opts("old", 1)
	o.ProtoMajor = 1 // the protocol before end-to-end encrypted audio
	if rj := neoclient.JoinRejected(t, s.url, o); rj.Reason != pb.RejectReason_REJECT_REASON_WRONG_VERSION {
		t.Fatalf("version reject %+v", rj)
	}
}

func TestReplacedClosesOldSession(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	o := s.opts("same", 1)
	o.AllowViolations = true
	first := neoclient.Join(t, s.url, o)
	o.Key = first.Key()
	neoclient.Join(t, s.url, o)
	ce, err := first.AwaitClose(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED) {
		t.Fatalf("old session closed with %v", ce.Code)
	}
}

func TestHelloTimeout(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(_ *config.Config, o *session.Options) { o.HelloTimeout = 300 * time.Millisecond })
	d := &webtransport.Dialer{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec // test
	defer d.Close()
	_, sess, err := d.Dial(ctxT(t), s.url, http.Header{"Origin": {"https://127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	str, err := sess.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	_ = wire.WriteStreamKind(str, wire.StreamControl)
	select {
	case <-sess.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("session not closed after the Hello deadline")
	}
	_, err = sess.AcceptStream(context.Background())
	var se *webtransport.SessionError
	want := wire.RejectCode(pb.RejectReason_REJECT_REASON_AUTH_TIMEOUT)
	if !errors.As(err, &se) || se.ErrorCode != webtransport.SessionErrorCode(want) {
		t.Fatalf("closed with %v, want %d", err, want)
	}
}

func TestRateLimitedText(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, _ *session.Options) { c.MessageLimit = 1; c.MessageBurst = 2 })
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	neoclient.Join(t, s.url, s.opts("b", 2))
	var limited bool
	for i := 0; i < 5; i++ {
		_, err := a.Request(ctxT(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "spam"})
		if neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED {
			limited = true
		}
	}
	if !limited {
		t.Fatal("text never rate limited")
	}
	// Other requests still work.
	if _, err := a.Request(ctxT(t), &pb.UserStateChange{SelfMute: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
}

// TestRateLimitedPing: a Ping flood is answered RATE_LIMITED once its own
// bucket is empty, so it cannot fill the actor inbox; other requests keep
// their own budget.
func TestRateLimitedPing(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	var limited, ok int
	for i := 0; i < 60; i++ {
		_, err := a.Request(ctxT(t), &pb.Ping{ClientTimeUs: uint64(i)})
		switch {
		case err == nil:
			ok++
		case neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED:
			limited++
		default:
			t.Fatal(err)
		}
	}
	if limited == 0 || ok < 20 {
		t.Fatalf("%d pings answered, %d rate limited; want >= 20 answered and some limited", ok, limited)
	}
	if _, err := a.Request(ctxT(t), &pb.UserStateChange{SelfMute: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
}

// TestRateLimitedVoiceTargetSet: VoiceTargetSet (each one forces a voice
// snapshot rebuild) has its own tight bucket, roomy enough for a client
// re-applying all 30 targets after a reconnect.
func TestRateLimitedVoiceTargetSet(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	var limited, ok int
	for i := 0; i < 80; i++ {
		_, err := a.Request(ctxT(t), &pb.VoiceTargetSet{Id: uint32(1 + i%30), Targets: []*pb.VoiceTargetSet_Target{{ChannelId: proto.Uint32(0)}}})
		switch {
		case err == nil:
			ok++
		case neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED:
			limited++
		default:
			t.Fatal(err)
		}
	}
	if ok < 30 || limited == 0 {
		t.Fatalf("%d VoiceTargetSet accepted, %d rate limited; want >= 30 accepted and some limited", ok, limited)
	}
	if _, err := a.Request(ctxT(t), &pb.UserStateChange{SelfMute: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
}

// TestRateLimitedQueryUsers: QueryUsers (a store read on the actor) has its
// own tight bucket.
func TestRateLimitedQueryUsers(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	var limited, ok int
	for i := 0; i < 40; i++ {
		_, err := neoclient.Call[*pb.QueryUsersResult](ctxT(t), a, &pb.QueryUsers{Names: []string{"nobody"}})
		switch {
		case err == nil:
			ok++
		case neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED:
			limited++
		default:
			t.Fatal(err)
		}
	}
	if ok < 5 || limited < 10 {
		t.Fatalf("%d QueryUsers accepted, %d rate limited; want >= 5 accepted and >= 10 limited", ok, limited)
	}
	if _, err := a.Request(ctxT(t), &pb.UserStateChange{SelfMute: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
}

func TestBlobDefaultUnimplemented(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	a := neoclient.Join(t, s.url, s.opts("a", 1))
	hdr, _, err := a.BlobGet(ctxT(t), make([]byte, 32))
	if hdr == nil && err == nil {
		t.Fatal("no answer")
	}
	if hdr != nil && hdr.Code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("blob get %v", hdr)
	}
	res, err := a.BlobPut(ctxT(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "text/plain", []byte("hi"))
	if res == nil && err == nil {
		t.Fatal("no put answer")
	}
	if res != nil && res.Code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("blob put %v", res)
	}
}
