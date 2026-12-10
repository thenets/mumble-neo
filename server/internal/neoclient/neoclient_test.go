package neoclient_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neoclient/internal/fakeserver"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

const wait = 5 * time.Second

func opts(s *fakeserver.Server, name string, probe byte) neoclient.Options {
	return neoclient.Options{Name: name, CertHashes: [][32]byte{s.CertHash}, ProbeID: probe}
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), wait)
	t.Cleanup(cancel)
	return c
}

func TestJoinSnapshotAndRoster(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))

	if a.Session() == 0 || b.Session() == 0 || a.Session() == b.Session() {
		t.Fatalf("sessions %d %d", a.Session(), b.Session())
	}
	// bob's snapshot already has alice; alice learns of bob by delta.
	if u := b.UserNamed("alice"); u == nil || u.GetFingerprint() != string(a.Fingerprint()) {
		t.Fatalf("bob's snapshot alice = %v", u)
	}
	u, err := a.WaitUser("bob", wait)
	if err != nil {
		t.Fatal(err)
	}
	if u.GetChannelId() != 1 || u.GetFingerprint() != string(b.Fingerprint()) {
		t.Fatalf("alice sees bob as %v", u)
	}
	st := a.State()
	if !st.Synced || st.Config.GetServerName() != "fake" || st.Sync.GetWelcomeText() == "" {
		t.Fatalf("state %+v", st)
	}
	if st.ChannelNamed("Lobby") == nil || st.Channels[0].GetName() != "Root" {
		t.Fatalf("channels %v", st.Channels)
	}
	if got := st.InChannel(1); !slices.Equal(got, []uint32{a.Session(), b.Session()}) {
		t.Fatalf("lobby %v", got)
	}
	seen := strings.Join(a.Seen(), ",")
	if !strings.HasPrefix(seen, "ServerHello,ServerConfig,ChannelState,ChannelState,UserState,ServerSync") {
		t.Fatalf("handshake log %s", seen)
	}

	b.Close()
	if err := a.WaitGone("bob", wait); err != nil {
		t.Fatal(err)
	}
	rm := neoclient.Await(t, a, wait, func(m *pb.UserRemoved) bool { return m.Session == b.Session() })
	if rm.Reason != pb.RemoveReason_REMOVE_REASON_LEFT {
		t.Fatalf("reason %v", rm.Reason)
	}
	if ce := b.CloseErr(); ce == nil || ce.Remote || ce.Code != wire.CloseNormal {
		t.Fatalf("bob close %v", ce)
	}
}

func TestRequests(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))

	mark := b.Mark()
	res, err := neoclient.Call[*pb.Result](ctx(t), a, &pb.ChannelCreate{Parent: 1, Name: "Games"})
	if err != nil {
		t.Fatal(err)
	}
	if res.ChannelId < 2 {
		t.Fatalf("result %v", res)
	}
	// The delta reaches the other client, and the mirror has it.
	cs := neoclient.AwaitSince(t, b, mark, wait, func(m *pb.ChannelState) bool { return m.ChannelId == res.ChannelId })
	if cs.GetName() != "Games" {
		t.Fatalf("delta %v", cs)
	}
	if ch := a.ChannelNamed("Games"); ch == nil || ch.GetParent() != 1 {
		t.Fatalf("mirror %v", ch)
	}

	// Typed failure: a non-OK Result is the reply and a *ResultError.
	sm, err := a.Request(ctx(t), &pb.UserStateChange{Session: b.Session(), ChannelId: proto.Uint32(0)})
	var re *neoclient.ResultError
	if !errors.As(err, &re) || re.Result.Code != pb.Code_CODE_PERMISSION_DENIED || re.Result.Permission != 0x20 {
		t.Fatalf("err %v", err)
	}
	if sm.GetResult() == nil || neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("reply %v", sm)
	}
	if _, err := neoclient.Call[*pb.AclState](ctx(t), a, &pb.AclGet{ChannelId: 0}); neoclient.CodeOf(err) != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("AclGet: %v", err)
	}
	// Asking for the wrong reply type is an error, not a zero value.
	if _, err := neoclient.Call[*pb.Pong](ctx(t), a, &pb.TokensSet{}); err == nil {
		t.Fatal("Call[*pb.Pong] on a Result succeeded")
	}
	// Not a ClientMessage body.
	if _, err := a.Send(&pb.Pong{}); err == nil {
		t.Fatal("sent a server message")
	}

	// Concurrent requests each get their own reply.
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			pong, err := neoclient.Call[*pb.Pong](ctx(t), a, &pb.Ping{ClientTimeUs: uint64(i + 1)})
			if err != nil || pong.ClientTimeUs != uint64(i+1) {
				t.Errorf("ping %d: %v %v", i, pong, err)
			}
		}(i)
	}
	wg.Wait()

	if _, err := a.Ping(ctx(t)); err != nil {
		t.Fatal(err)
	}
	rtt, err := a.DatagramPing(ctx(t))
	if err != nil || rtt <= 0 {
		t.Fatalf("datagram ping %v %v", rtt, err)
	}
}

func TestStateDeltas(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))
	if _, err := a.WaitUser("bob", wait); err != nil {
		t.Fatal(err)
	}

	res, err := neoclient.Call[*pb.Result](ctx(t), a, &pb.ChannelCreate{Parent: 0, Name: "Side"})
	if err != nil {
		t.Fatal(err)
	}
	side := res.ChannelId
	if _, err := a.Request(ctx(t), &pb.ChannelUpdate{ChannelId: 1, LinksAdd: []uint32{side}}); err != nil {
		t.Fatal(err)
	}
	b.AwaitState(t, wait, "link", func(s *neoclient.State) bool { return slices.Equal(s.Channels[1].Links, []uint32{side}) })
	if _, err := a.Request(ctx(t), &pb.ChannelUpdate{ChannelId: 1, LinksRemove: []uint32{side}, Name: proto.String("Hall")}); err != nil {
		t.Fatal(err)
	}
	b.AwaitState(t, wait, "unlink+rename", func(s *neoclient.State) bool {
		return len(s.Channels[1].Links) == 0 && s.Channels[1].GetName() == "Hall"
	})

	if err := b.JoinChannel(ctx(t), side); err != nil {
		t.Fatal(err)
	}
	a.AwaitState(t, wait, "bob moved", func(s *neoclient.State) bool { return s.Users[b.Session()].GetChannelId() == side })
	if err := b.SetSelf(ctx(t), true, false); err != nil {
		t.Fatal(err)
	}
	a.AwaitState(t, wait, "bob self-muted", func(s *neoclient.State) bool { return s.Users[b.Session()].GetSelfMute() })
	// A delta only touches what it carries: the name survived the mute.
	if u := a.User(b.Session()); u.GetName() != "bob" || u.GetChannelId() != side {
		t.Fatalf("bob %v", u)
	}

	// Removing a channel with bob in it moves bob first.
	if _, err := a.Request(ctx(t), &pb.ChannelRemove{ChannelId: side}); err != nil {
		t.Fatal(err)
	}
	a.AwaitState(t, wait, "channel removed", func(s *neoclient.State) bool {
		return s.Channels[side] == nil && s.Users[b.Session()].GetChannelId() == 0
	})

	st := a.State()
	if st.Version == 0 {
		t.Fatal("no state_version tracked")
	}
	// The copy is independent of the mirror.
	st.Users[b.Session()].Name = proto.String("mallory")
	if a.User(b.Session()).GetName() != "bob" {
		t.Fatal("State() aliased the mirror")
	}
}

func TestChat(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))
	mark := b.Mark()
	if err := a.Chat(ctx(t), "hello bob"); err != nil {
		t.Fatal(err)
	}
	m := b.AwaitChat(t, "hello", wait)
	if m.Actor != a.Session() {
		t.Fatalf("actor %d", m.Actor)
	}
	// The sender does not get its own message back.
	neoclient.ExpectNoneSince(t, a, 0, 200*time.Millisecond, func(m *pb.TextMessage) bool { return true })
	if n := neoclient.Count(b, func(m *pb.TextMessage) bool { return true }); n != 1 {
		t.Fatalf("count %d", n)
	}
	if got := neoclient.All[*pb.TextMessage](b, nil); len(got) != 1 || len(b.Messages(mark)) == 0 {
		t.Fatalf("all %v", got)
	}
}

// fakeTB records a fatal failure instead of failing the real test, so the
// assertion helpers' own failure paths can be tested.
type fakeTB struct {
	testing.TB
	mu     sync.Mutex
	failed string
}

func (f *fakeTB) Helper() {}
func (f *fakeTB) Fatalf(format string, args ...any) {
	f.mu.Lock()
	f.failed = fmt.Sprintf(format, args...)
	f.mu.Unlock()
	runtime.Goexit()
}

func (f *fakeTB) run(fn func(tb testing.TB)) string {
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn(f)
	}()
	<-done
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.failed
}

func TestAssertionsFail(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))
	if err := a.Chat(ctx(t), "early"); err != nil {
		t.Fatal(err)
	}
	b.AwaitChat(t, "early", wait)

	// ExpectNone sees what is already buffered: it fails even though nothing
	// new arrives in the window.
	if msg := (&fakeTB{TB: t}).run(func(tb testing.TB) {
		neoclient.ExpectNone(tb, b, 100*time.Millisecond, func(m *pb.TextMessage) bool { return m.Message == "early" })
	}); !strings.Contains(msg, "unexpected") {
		t.Fatalf("ExpectNone did not fail on a buffered message: %q", msg)
	}
	// ...but the Since variant with a later mark does not.
	mark := b.Mark()
	if msg := (&fakeTB{TB: t}).run(func(tb testing.TB) {
		neoclient.ExpectNoneSince(tb, b, mark, 100*time.Millisecond, func(m *pb.TextMessage) bool { return true })
	}); msg != "" {
		t.Fatalf("ExpectNoneSince failed: %s", msg)
	}
	// And catches one that arrives inside the window.
	go func() {
		time.Sleep(50 * time.Millisecond)
		_ = a.Chat(context.Background(), "late")
	}()
	if msg := (&fakeTB{TB: t}).run(func(tb testing.TB) {
		neoclient.ExpectNoneSince(tb, b, mark, 2*time.Second, func(m *pb.TextMessage) bool { return true })
	}); !strings.Contains(msg, "late") {
		t.Fatalf("ExpectNoneSince missed a message in the window: %q", msg)
	}
	// Await times out with the log in the message.
	if msg := (&fakeTB{TB: t}).run(func(tb testing.TB) {
		neoclient.Await(tb, b, 100*time.Millisecond, func(m *pb.BanList) bool { return true })
	}); !strings.Contains(msg, "timed out") || !strings.Contains(msg, "ServerSync") {
		t.Fatalf("Await failure: %q", msg)
	}
	// ExpectNoNewAudioFrom catches audio after the baseline.
	base := b.AudioCount(a.Session())
	a.StartAudio(wire.TargetNormal)
	if msg := (&fakeTB{TB: t}).run(func(tb testing.TB) {
		b.ExpectNoNewAudioFrom(tb, a.Session(), base, 2*time.Second)
	}); !strings.Contains(msg, "unexpected audio") {
		t.Fatalf("ExpectNoNewAudioFrom: %q", msg)
	}
	a.StopAudio()
}

func TestVoiceDatagrams(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	b := neoclient.Join(t, s.URL, opts(s, "bob", 2))
	if _, err := a.WaitUser("bob", wait); err != nil {
		t.Fatal(err)
	}

	a.StartAudio(wire.TargetNormal)
	f := b.AwaitProbe(t, a.Session(), 1, wait)
	if f.Context != wire.ContextNormal || f.Stream || f.Sender != a.Session() {
		t.Fatalf("frame %+v", f)
	}
	if id, ok := f.Probe(); !ok || id != 1 {
		t.Fatal("not a probe frame")
	}
	if !b.IsTalking(a.Session()) {
		t.Fatal("not talking")
	}
	// seq advances by 2 per 20 ms frame.
	if fs := b.Frames(a.Session()); len(fs) >= 2 {
		d := wire.SeqDiff(fs[len(fs)-1].Seq, fs[len(fs)-2].Seq)
		if d != 2 {
			t.Logf("consecutive seq step %d (loss/reorder on loopback?)", d)
		}
	}
	a.StopAudio()
	// The two terminators arrive.
	deadline := time.Now().Add(wait)
	for {
		fs := b.Frames(a.Session())
		if n := len(fs); n >= 2 && fs[n-1].Terminator && fs[n-2].Terminator && len(fs[n-1].Body) == voiceprobe.TerminatorSize {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no terminators")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if b.IsTalking(a.Session()) {
		t.Fatal("still talking after terminator")
	}
	settled := b.SettledFrom(a.Session(), 2*time.Second)
	if settled != b.AudioCount(a.Session()) || settled < 3 {
		t.Fatalf("settled %d", settled)
	}
	b.ExpectNoNewAudioFrom(t, a.Session(), settled, 200*time.Millisecond)

	// Loopback comes back to the sender only.
	baseB := b.AudioCount(a.Session())
	if err := a.SendProbe(wire.TargetLoopback); err != nil {
		t.Fatal(err)
	}
	lf := a.AwaitAudio(t, a.Session(), wait)
	if lf.Context != wire.ContextLoopback {
		t.Fatalf("loopback context %s", lf.ContextName())
	}
	b.ExpectNoNewAudioFrom(t, a.Session(), baseB, 200*time.Millisecond)

	// Whisper stand-in with a position.
	pos := wire.Position{1, 5, 2, 27: 9} // a sealed position: opaque bytes
	if err := a.SendVoice(uint8(b.Session()), 100, voiceprobe.Frame(1, 7), neoclient.VoiceFlags{Pos: &pos}); err != nil {
		t.Fatal(err)
	}
	wf, err := b.WaitNewAudio(a.Session(), baseB, wait)
	if err != nil {
		t.Fatal(err)
	}
	if wf.Context != wire.ContextWhisper || !wf.HasPos || wf.Pos != pos || wf.Seq != 100 || voiceprobe.Seq(wf.Body) != 7 {
		t.Fatalf("whisper %+v", wf)
	}
	if st := a.VoiceStats(); st.DatagramsSent == 0 || st.StreamSent != 0 {
		t.Fatalf("stats %+v", st)
	}
}

func TestVoiceFallbackStreams(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	o := opts(s, "carol", 3)
	o.NoDatagrams = true
	c := neoclient.Join(t, s.URL, o)
	if _, err := a.WaitUser("carol", wait); err != nil {
		t.Fatal(err)
	}

	// carol has no datagrams: what she sends goes up 0x03, what she hears
	// comes down 0x13.
	if err := c.SendProbe(wire.TargetNormal); err != nil {
		t.Fatal(err)
	}
	f := a.AwaitProbe(t, c.Session(), 3, wait)
	if f.Stream {
		t.Fatal("alice supports datagrams but got a stream frame")
	}
	if err := a.SendProbe(wire.TargetNormal); err != nil {
		t.Fatal(err)
	}
	g := c.AwaitProbe(t, a.Session(), 1, wait)
	if !g.Stream {
		t.Fatal("carol got a datagram")
	}
	if st := c.VoiceStats(); st.StreamSent != 1 || st.DatagramsSent != 0 || st.StreamRecv == 0 {
		t.Fatalf("carol stats %+v", st)
	}

	// An oversize frame from a datagram client switches to the stream, and
	// arrives whole.
	big := bytes.Repeat([]byte{0xAB}, 1500)
	base := c.AudioCount(a.Session())
	if err := a.SendVoice(wire.TargetNormal, 500, big, neoclient.VoiceFlags{}); err != nil {
		t.Fatal(err)
	}
	h, err := c.WaitNewAudio(a.Session(), base, wait)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(h.Body, big) {
		t.Fatalf("oversize frame changed: %d bytes", len(h.Body))
	}
	if st := a.VoiceStats(); st.StreamSent != 1 {
		t.Fatalf("alice stats %+v", st)
	}
	// Forcing the stream works too.
	if err := a.SendVoice(wire.TargetLoopback, 2, []byte{1, 2, 3}, neoclient.VoiceFlags{Stream: true}); err != nil {
		t.Fatal(err)
	}
	if lf := a.AwaitAudio(t, a.Session(), wait); lf.Context != wire.ContextLoopback {
		t.Fatalf("loopback %+v", lf)
	}
}

func TestBlobs(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	data := bytes.Repeat([]byte("avatar"), 20000) // 120 KB, several QUIC packets
	res, err := a.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", data)
	if err != nil {
		t.Fatal(err)
	}
	hdr, got, err := a.BlobGet(ctx(t), res.Hash)
	if err != nil {
		t.Fatal(err)
	}
	if hdr.Mime != "image/png" || !bytes.Equal(got, data) {
		t.Fatalf("blob %v (%d bytes)", hdr, len(got))
	}
	// Empty blob.
	empty := s.PutBlob("text/markdown", nil)
	if _, got, err := a.BlobGet(ctx(t), empty); err != nil || len(got) != 0 {
		t.Fatalf("empty blob %v %v", got, err)
	}
	if _, _, err := a.BlobGet(ctx(t), make([]byte, 32)); neoclient.CodeOf(err) != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("missing blob: %v", err)
	}
	if _, err := a.BlobPutRaw(ctx(t), &pb.BlobPut{Size: 3, Sha256: make([]byte, 32)}, []byte("abc")); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad hash: %v", err)
	}
	// Several in parallel, alongside control traffic.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			d := bytes.Repeat([]byte{byte(i)}, 5000+i)
			r, err := a.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "application/octet-stream", d)
			if err != nil {
				t.Error(err)
				return
			}
			if _, g, err := a.BlobGet(ctx(t), r.Hash); err != nil || !bytes.Equal(g, d) {
				t.Errorf("blob %d: %v", i, err)
			}
		}(i)
	}
	wg.Wait()
	if _, err := a.Ping(ctx(t)); err != nil {
		t.Fatal(err)
	}
}

func TestRejections(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{Password: "sesame"})

	o := opts(s, "alice", 1)
	re := neoclient.JoinRejected(t, s.URL, o)
	if re.Reason != pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD || re.Code != 103 || re.Reject == nil {
		t.Fatalf("no password: %+v", re)
	}

	o.Password = "sesame"
	o.Authority = "evil.example:443"
	if re := neoclient.JoinRejected(t, s.URL, o); re.Reason != pb.RejectReason_REJECT_REASON_BAD_SIGNATURE || re.Code != 107 {
		t.Fatalf("wrong authority: %+v", re)
	}

	o.Authority = ""
	o.ProtoMajor = 1 // the protocol before end-to-end encrypted audio
	if re := neoclient.JoinRejected(t, s.URL, o); re.Reason != pb.RejectReason_REJECT_REASON_WRONG_VERSION {
		t.Fatalf("version: %+v", re)
	}

	o.ProtoMajor = 0
	a := neoclient.Join(t, s.URL, o)
	o2 := opts(s, "alice", 2)
	o2.Password = "sesame"
	if re := neoclient.JoinRejected(t, s.URL, o2); re.Reason != pb.RejectReason_REJECT_REASON_USERNAME_IN_USE {
		t.Fatalf("name in use: %+v", re)
	}
	if _, err := a.Ping(ctx(t)); err != nil {
		t.Fatal(err)
	}
}

// TestRejectRace: when the close overtakes the Reject frame, the reason
// still comes from the close code.
func TestRejectRace(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{Password: "x", RejectGrace: time.Nanosecond})
	for i := 0; i < 5; i++ {
		re := neoclient.JoinRejected(t, s.URL, opts(s, "alice", 1))
		if re.Reason != pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD {
			t.Fatalf("attempt %d: %+v", i, re)
		}
	}
}

func TestOriginAndCertificates(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{AllowedOrigin: "https://good.example"})

	o := opts(s, "alice", 1)
	o.Origin = "https://evil.example"
	_, err := neoclient.Dial(ctx(t), s.URL, o)
	var he *neoclient.HTTPError
	if !errors.As(err, &he) || he.Status != 403 {
		t.Fatalf("bad origin: %v", err)
	}

	o.Origin = "https://good.example"
	o.CertHashes = [][32]byte{{1, 2, 3}}
	if _, err := neoclient.Dial(ctx(t), s.URL, o); err == nil || !strings.Contains(err.Error(), "not pinned") {
		t.Fatalf("wrong pin: %v", err)
	}
	o.CertHashes = nil
	if _, err := neoclient.Dial(ctx(t), s.URL, o); err == nil {
		t.Fatal("unpinned self-signed certificate accepted")
	}
	o.InsecureSkipVerify = true
	neoclient.Join(t, s.URL, o)
}

func TestReplacedAndKicked(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	a := neoclient.Join(t, s.URL, opts(s, "alice", 1))
	watcher := neoclient.Join(t, s.URL, opts(s, "watcher", 9))

	// The same identity again replaces the first session.
	o := opts(s, "alice", 1)
	o.Key = a.Key()
	a2 := neoclient.Join(t, s.URL, o)
	ce, err := a.AwaitClose(wait)
	if err != nil {
		t.Fatal(err)
	}
	if r, ok := ce.Code.Remove(); !ok || r != pb.RemoveReason_REMOVE_REASON_REPLACED || !ce.Remote {
		t.Fatalf("replaced close %v", ce)
	}
	if a2.Fingerprint() != a.Fingerprint() {
		t.Fatal("fingerprint changed with the same key")
	}
	if _, err := a.Ping(ctx(t)); !errors.Is(err, neoclient.ErrClosed) {
		t.Fatalf("ping on closed client: %v", err)
	}
	// Waits on a closed client return promptly with ErrClosed.
	start := time.Now()
	if _, err := neoclient.Wait(a, wait, func(*pb.BanList) bool { return true }); !errors.Is(err, neoclient.ErrClosed) || time.Since(start) > time.Second {
		t.Fatalf("wait on closed: %v after %s", err, time.Since(start))
	}

	s.Kick(a2.Session(), pb.RemoveReason_REMOVE_REASON_KICKED)
	ce, err = a2.AwaitClose(wait)
	if err != nil || ce.Code != 201 {
		t.Fatalf("kick close %v %v", ce, err)
	}
	rm := neoclient.Await(t, watcher, wait, func(m *pb.UserRemoved) bool { return m.Session == a2.Session() })
	if rm.Reason != pb.RemoveReason_REMOVE_REASON_KICKED {
		t.Fatalf("removed %v", rm)
	}
}

func TestViolationsAndUnknownMessages(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	o := opts(s, "alice", 1)
	o.AllowViolations = true
	a := neoclient.Join(t, s.URL, o)
	if v := a.Violations(); len(v) != 0 {
		t.Fatalf("violations after join: %v", v)
	}

	// An unknown field (as from a newer server) is tolerated.
	unknown := protowire.AppendTag(nil, 999, protowire.VarintType)
	unknown = protowire.AppendVarint(unknown, 7)
	frame := protowire.AppendVarint(nil, uint64(len(unknown)))
	if err := s.InjectRaw(a.Session(), append(frame, unknown...)); err != nil {
		t.Fatal(err)
	}
	if _, err := neoclient.Wait(a, wait, func(m *pb.ServerMessage) bool { return neoclient.Body(m) == nil }); err != nil {
		t.Fatal(err)
	}

	// A delta whose state_version does not increase is flagged.
	v := a.State().Version
	if err := s.Inject(a.Session(), neoclient.WrapServer(0, v, &pb.UserState{Session: a.Session(), SelfMute: proto.Bool(true)})); err != nil {
		t.Fatal(err)
	}
	if err := s.Inject(a.Session(), neoclient.WrapServer(0, 0, &pb.UserRemoved{Session: 4242})); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Ping(ctx(t)); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(a.Violations(), "\n")
	if !strings.Contains(got, "must strictly increase") || !strings.Contains(got, "without state_version") ||
		!strings.Contains(got, "unknown session 4242") {
		t.Fatalf("violations:\n%s", got)
	}
}

func TestEnvelopeHelpers(t *testing.T) {
	cm, err := neoclient.WrapClient(5, &pb.ChannelCreate{Name: "x"})
	if err != nil || cm.Req != 5 || cm.GetChannelCreate().GetName() != "x" {
		t.Fatalf("%v %v", cm, err)
	}
	if b, ok := neoclient.ClientBody(cm).(*pb.ChannelCreate); !ok || b.Name != "x" {
		t.Fatal("ClientBody")
	}
	sm := neoclient.WrapServer(1, 2, &pb.UserState{Session: 3})
	if sm.GetUserState().GetSession() != 3 || neoclient.TypeName(sm) != "UserState" {
		t.Fatal("WrapServer")
	}
	// UserStateChange (client) and UserState (server) share a field name but
	// not a type; each side wraps only its own.
	if _, err := neoclient.WrapClient(1, &pb.UserState{}); err == nil {
		t.Fatal("wrapped a server message as a client one")
	}
}
