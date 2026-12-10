package integration

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"math"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/app"
	"github.com/thenets/mumble-neo/server/internal/config"
	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/mumble/bridge"
	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/opus"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The classic Mumble gateway (internal/mumble/bridge) through the real
// server: a scripted classic client (classictest, proven against murmur)
// and neo clients running the real end-to-end encryption, in the same
// channels, see each other, talk both ways over UDP and the TCP tunnel,
// chat and move, and stay connected.

var (
	v15 = mumblewire.MakeVersion(1, 5, 0)
	v14 = mumblewire.MakeVersion(1, 4, 287)
)

func classicWorld(t *testing.T, configure ...func(*config.Config)) *world {
	t.Helper()
	o := neotest.Options{Classic: true}
	if len(configure) > 0 {
		o.Configure = configure[0]
	}
	return newWorld(t, o)
}

// classicClient connects a classic client (closed at cleanup). Without a
// certificate in cfg it makes one, so the user has a stable identity.
func classicClient(t *testing.T, w *world, cfg classictest.Config) *classictest.Client {
	t.Helper()
	c, err := dialClassic(t, w, cfg)
	if err != nil {
		t.Fatalf("classic %s: %v", cfg.Username, err)
	}
	return c
}

func dialClassic(t *testing.T, w *world, cfg classictest.Config) (*classictest.Client, error) {
	t.Helper()
	cfg.Addr = w.ClassicAddr
	if cfg.Certificate == nil {
		cert, err := classictest.SelfSignedCert(cfg.Username)
		if err != nil {
			t.Fatal(err)
		}
		cfg.Certificate = &cert
	}
	if cfg.Logf == nil {
		cfg.Logf = t.Logf
	}
	c, err := classictest.Dial(ctx(t), cfg)
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { c.Close() })
	return c, nil
}

func e2eeNeo(t *testing.T, w *world, name string) *neoclient.Client {
	t.Helper()
	return w.Client(t, name, neoclient.Options{E2ee: &e2eeclient.Options{}})
}

// tone is a 440 Hz sine, n samples from sample offset.
func tone(offset, n int) []int16 {
	pcm := make([]int16, n)
	for i := range pcm {
		pcm[i] = int16(0.3 * 32767 * math.Sin(2*math.Pi*440*float64(offset+i)/48000))
	}
	return pcm
}

// opusStream encodes count packets of ms milliseconds of a tone, as a
// Mumble client with that "audio per packet" setting sends.
func opusStream(t *testing.T, ms, count int) [][]byte {
	t.Helper()
	codec, err := opusnorm.NewCodec(40000)
	if err != nil {
		t.Fatal(err)
	}
	defer codec.Close()
	n := ms * 48
	out := make([][]byte, count)
	for i := range out {
		if out[i], err = codec.Encode(tone(i*n, n)); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

// classicTalk sends a talk spurt from a classic client, paced in real time
// (the router's bandwidth bucket drops bursts), numbered in 10 ms units
// from frame, the last packet carrying the terminator. It returns the
// next frame number and the path the packets took.
func classicTalk(t *testing.T, c *classictest.Client, target uint32, ms int, packets [][]byte, frame uint64) (uint64, classictest.Path) {
	t.Helper()
	var path classictest.Path
	tick := time.NewTicker(time.Duration(ms) * time.Millisecond)
	defer tick.Stop()
	for i, p := range packets {
		var err error
		path, err = c.SendAudio(mumblewire.Audio{TargetOrContext: target, FrameNumber: frame, Opus: p, Terminator: i == len(packets)-1})
		if err != nil {
			t.Fatalf("classic send: %v", err)
		}
		frame += uint64(ms / 10)
		<-tick.C
	}
	return frame, path
}

// awaitClassicAudio collects the voice packets a classic client receives
// from sender until want arrived (or fails).
func awaitClassicAudio(t *testing.T, c *classictest.Client, sender uint32, want int) []classictest.Received {
	t.Helper()
	var got []classictest.Received
	deadline := time.After(wait)
	for len(got) < want {
		select {
		case r := <-c.Audio():
			if r.Sender == sender {
				got = append(got, r)
			}
		case <-deadline:
			t.Fatalf("classic client got %d of %d voice packets from session %d", len(got), want, sender)
		}
	}
	return got
}

// drainAudio empties a classic client's received voice.
func drainAudio(c *classictest.Client) {
	for {
		select {
		case <-c.Audio():
		default:
			return
		}
	}
}

func TestClassicBridge(t *testing.T) {
	for _, tc := range []struct {
		name    string
		version mumblewire.Version
		format  mumblewire.Format
	}{
		{"protobuf", v15, mumblewire.FormatProtobuf},
		{"legacy", v14, mumblewire.FormatLegacy},
	} {
		t.Run(tc.name, func(t *testing.T) { testClassicBridge(t, tc.version, tc.format) })
	}
}

func testClassicBridge(t *testing.T, version mumblewire.Version, format mumblewire.Format) {
	w := classicWorld(t)
	neo := e2eeNeo(t, w, "nina")
	cl := classicClient(t, w, classictest.Config{Username: "carl", Version: version, PingInterval: time.Second})
	if cl.ServerVersion() != bridge.ServerVersion || cl.Format() != format {
		t.Fatalf("server version %s, format %s", cl.ServerVersion(), cl.Format())
	}

	// Both see each other; the neo peer sees a bridged user.
	nu, err := cl.WaitUser(ctx(t), "nina")
	if err != nil {
		t.Fatal(err)
	}
	if nu.GetSession() != neo.Session() || nu.GetChannelId() != 0 || nu.GetHash() == "" {
		t.Fatalf("classic view of nina: %v", nu)
	}
	cu, err := neo.WaitUser("carl", wait)
	if err != nil {
		t.Fatal(err)
	}
	if !cu.GetBridged() || cu.Session != cl.Session() {
		t.Fatalf("neo view of carl: bridged=%v session %d (classic says %d)", cu.GetBridged(), cu.Session, cl.Session())
	}
	if nb := neo.Self(); nb.GetBridged() {
		t.Fatal("a neo session is marked bridged")
	}
	ss := cl.ServerSync()
	if ss.GetMaxBandwidth() == 0 || ss.GetMaxBandwidth() >= w.Config().MaxBandwidth {
		t.Fatalf("ServerSync max_bandwidth %d (neo %d)", ss.GetMaxBandwidth(), w.Config().MaxBandwidth)
	}
	if err := cl.WaitUDP(ctx(t)); err != nil {
		t.Fatalf("UDP never answered: %v", err)
	}

	// Classic -> neo over UDP, every Mumble packet size: the neo peer
	// decrypts 20 ms Opus packets of the tone, whatever was sent.
	codec, err := opusnorm.NewCodec(0)
	if err != nil {
		t.Fatal(err)
	}
	defer codec.Close()
	frame := uint64(1000)
	for _, ms := range []int{20, 10, 40, 60} {
		baseline := len(neo.Decrypted(cl.Session()))
		packets := opusStream(t, ms, 600/ms) // 600 ms of speech
		var path classictest.Path
		frame, path = classicTalk(t, cl, 0, ms, packets, frame)
		if path != classictest.PathUDP {
			t.Fatalf("%d ms: sent over %s, want UDP", ms, path)
		}
		// 30 frames of 20 ms, plus the terminator.
		var got []e2eeclient.Opened
		if err := neoWait(func() bool {
			got = neo.Decrypted(cl.Session())[baseline:]
			return len(got) > 0 && got[len(got)-1].Terminator
		}); err != nil {
			t.Fatalf("%d ms: the neo peer decrypted %d frames and no terminator", ms, len(got))
		}
		var frames []e2eeclient.Opened
		for _, o := range got {
			// The previous spurt's second terminator copy may land here.
			if o.Terminator {
				continue
			}
			frames = append(frames, o)
			if d, err := opus.Duration(o.Opus); err != nil || d != 20*time.Millisecond {
				t.Fatalf("%d ms: the neo peer got a %v packet (%v)", ms, d, err)
			}
			if pcm, err := codec.Decode(o.Opus); err != nil || len(pcm) != 960 {
				t.Fatalf("%d ms: frame decodes to %d samples (%v)", ms, len(pcm), err)
			}
			if ms == 20 && !containsPacket(packets, o.Opus) {
				t.Fatalf("20 ms packets were not passed through unchanged")
			}
		}
		// Bandwidth drops or a late frame may cost one or two; most arrive.
		if len(frames) < 26 || len(frames) > 31 {
			t.Fatalf("%d ms: %d frames of 20 ms for 600 ms of speech", ms, len(frames))
		}
		// Numbered in 10 ms units, 2 per frame (frames lost to the
		// bandwidth bucket leave a gap).
		for i := 1; i < len(frames); i++ {
			if d := frames[i].Seq - frames[i-1].Seq; d == 0 || d%2 != 0 || d > 8 {
				t.Fatalf("%d ms: neo seq went %d -> %d", ms, frames[i-1].Seq, frames[i].Seq)
			}
		}
	}

	// Neo -> classic over UDP: the Opus arrives unchanged, numbered in
	// increasing 10 ms units, then a terminator.
	drainAudio(cl)
	sent := opusStream(t, 20, 10)
	neoTalk(t, neo, 500, sent)
	got := awaitClassicAudio(t, cl, neo.Session(), len(sent)+1)
	for i, r := range got {
		if r.Via != classictest.PathUDP {
			t.Fatalf("packet %d came over %s, want UDP", i, r.Via)
		}
		if r.TargetOrContext != mumblewire.ContextNormal {
			t.Fatalf("context %d", r.TargetOrContext)
		}
		if i < len(sent) && !bytes.Equal(r.Opus, sent[i]) {
			t.Fatalf("packet %d: Opus changed on the way", i)
		}
		if i > 0 && r.FrameNumber != got[i-1].FrameNumber+2 {
			t.Fatalf("frame numbers %d -> %d", got[i-1].FrameNumber, r.FrameNumber)
		}
	}
	if !got[len(sent)].Terminator {
		t.Fatal("no terminator after the neo spurt")
	}

	// With the tunnel forced (as a client whose UDP is blocked does), voice
	// goes both ways over TCP.
	if err := cl.SetTunnel(true); err != nil {
		t.Fatal(err)
	}
	if err := cl.SyncTCP(ctx(t)); err != nil {
		t.Fatal(err)
	}
	drainAudio(cl)
	neoTalk(t, neo, 600, sent)
	for i, r := range awaitClassicAudio(t, cl, neo.Session(), len(sent)) {
		if r.Via != classictest.PathTunnel {
			t.Fatalf("packet %d came over %s with the tunnel on", i, r.Via)
		}
	}
	baseline := len(neo.Decrypted(cl.Session()))
	if _, path := classicTalk(t, cl, 0, 20, opusStream(t, 20, 10), frame); path != classictest.PathTunnel {
		t.Fatalf("classic sent over %s with the tunnel on", path)
	}
	if _, err := neo.WaitDecrypted(cl.Session(), baseline, wait); err != nil {
		t.Fatal(err)
	}
}

// neoTalk sends a spurt of encrypted 20 ms frames from a neo client,
// paced in real time, then the terminator twice.
func neoTalk(t *testing.T, c *neoclient.Client, seq uint16, packets [][]byte) {
	t.Helper()
	for _, p := range packets {
		// Just after a join the key may not be distributable yet: retry.
		for range 50 {
			err := c.SendEncrypted(wire.TargetNormal, seq, p, false, nil)
			if err == nil {
				break
			}
			if err != e2eeclient.ErrWait {
				t.Fatal(err)
			}
			time.Sleep(10 * time.Millisecond)
		}
		seq += 2
		time.Sleep(20 * time.Millisecond)
	}
	for range 2 {
		if err := c.SendEncrypted(wire.TargetNormal, seq, nil, true, nil); err != nil {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func neoWait(cond func() bool) error {
	deadline := time.Now().Add(wait)
	for !cond() {
		if time.Now().After(deadline) {
			return context.DeadlineExceeded
		}
		time.Sleep(10 * time.Millisecond)
	}
	return nil
}

func containsPacket(ps [][]byte, p []byte) bool {
	for _, q := range ps {
		if bytes.Equal(p, q) {
			return true
		}
	}
	return false
}

// Text messages cross both ways, HTML on the classic side and Markdown on
// the neo side; channel moves too.
func TestClassicTextAndMoves(t *testing.T) {
	w := classicWorld(t)
	admin := w.admin(t, "root")
	lobby := mkChannel(t, admin, 0, "Lobby")
	neo := e2eeNeo(t, w, "nina")
	texts := make(chan *mumblepb.TextMessage, 16)
	cl := classicClient(t, w, classictest.Config{Username: "carl", OnMessage: func(_ mumblewire.MessageType, m proto.Message) {
		if tm, ok := m.(*mumblepb.TextMessage); ok {
			texts <- tm
		}
	}})
	if _, err := neo.WaitUser("carl", wait); err != nil {
		t.Fatal(err)
	}
	if ch := cl.Channels()[lobby]; ch == nil || ch.GetName() != "Lobby" || ch.GetParent() != 0 {
		t.Fatalf("classic view of the Lobby: %v", ch)
	}

	// Classic -> neo.
	if err := cl.Send(&mumblepb.TextMessage{ChannelId: []uint32{0}, Message: proto.String("<b>hello</b> from <i>classic</i> &amp; co")}); err != nil {
		t.Fatal(err)
	}
	m := neo.AwaitChat(t, "hello", wait)
	if m.Message != "**hello** from *classic* & co" || m.Actor != cl.Session() {
		t.Fatalf("neo got %q from %d", m.Message, m.Actor)
	}

	// Neo -> classic.
	if err := neo.Chat(ctx(t), "hi **carl**, see https://example.org <script>"); err != nil {
		t.Fatal(err)
	}
	select {
	case tm := <-texts:
		want := `hi <b>carl</b>, see <a href="https://example.org">https://example.org</a> &lt;script&gt;`
		if tm.GetMessage() != want || tm.GetActor() != neo.Session() {
			t.Fatalf("classic got %q from %d, want %q", tm.GetMessage(), tm.GetActor(), want)
		}
	case <-time.After(wait):
		t.Fatal("the classic client got no text message")
	}

	// The classic user moves; the neo peer sees it.
	if err := cl.Send(&mumblepb.UserState{Session: proto.Uint32(cl.Session()), ChannelId: proto.Uint32(lobby)}); err != nil {
		t.Fatal(err)
	}
	neo.AwaitState(t, wait, "carl in the Lobby", func(s *neoclient.State) bool {
		u := s.Users[cl.Session()]
		return u != nil && u.GetChannelId() == lobby
	})
	// The neo user moves; the classic client sees it.
	move(t, neo, lobby)
	if err := cl.Wait(ctx(t), func(c *classictest.Client) bool {
		u := c.Users()[neo.Session()]
		return u != nil && u.GetChannelId() == lobby
	}); err != nil {
		t.Fatalf("the classic client never saw nina move: %v", err)
	}
	// Self-mute and deafen.
	if err := cl.Send(&mumblepb.UserState{SelfMute: proto.Bool(true), SelfDeaf: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
	neo.AwaitState(t, wait, "carl muted and deafened", func(s *neoclient.State) bool {
		u := s.Users[cl.Session()]
		return u != nil && u.GetSelfMute() && u.GetSelfDeaf()
	})
}

// Whispers cross both ways: a classic VoiceTarget becomes the bridge's
// voice target (and its e2ee audience), and a neo whisper reaches the
// classic client with Mumble's whisper context.
func TestClassicWhisper(t *testing.T) {
	w := classicWorld(t)
	admin := w.admin(t, "root")
	away := mkChannel(t, admin, 0, "Away")
	neo := e2eeNeo(t, w, "nina")
	cl := classicClient(t, w, classictest.Config{Username: "carl", PingInterval: time.Second})
	if _, err := neo.WaitUser("carl", wait); err != nil {
		t.Fatal(err)
	}
	if err := cl.WaitUDP(ctx(t)); err != nil {
		t.Fatal(err)
	}
	move(t, neo, away) // not in carl's channel: only a whisper reaches her

	if err := cl.Send(&mumblepb.VoiceTarget{Id: proto.Uint32(3), Targets: []*mumblepb.VoiceTarget_Target{{Session: []uint32{neo.Session()}}}}); err != nil {
		t.Fatal(err)
	}
	if err := cl.SyncTCP(ctx(t)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // the bridge's VoiceTargetSet reaches the server
	classicTalk(t, cl, 3, 20, opusStream(t, 20, 10), 0)
	got, err := neo.WaitDecrypted(cl.Session(), 0, wait)
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Context != wire.ContextWhisper || got[0].Stream != 3 {
		t.Fatalf("context %d stream %d", got[0].Context, got[0].Stream)
	}

	neo.E2ee().SetVoiceTarget(5, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{cl.Session()}}})
	time.Sleep(100 * time.Millisecond)
	drainAudio(cl)
	seq := uint16(0)
	for range 5 {
		if err := neo.SendEncrypted(5, seq, opusStream(t, 20, 1)[0], false, nil); err != nil {
			t.Fatal(err)
		}
		seq += 2
		time.Sleep(20 * time.Millisecond)
	}
	r := awaitClassicAudio(t, cl, neo.Session(), 1)[0]
	if r.TargetOrContext != mumblewire.ContextWhisper {
		t.Fatalf("classic got context %d", r.TargetOrContext)
	}
}

// Refusals reach the classic client as Mumble rejects: a wrong password,
// and a ban (after the kick that set it, shown to the client).
func TestClassicRejects(t *testing.T) {
	w := classicWorld(t, func(c *config.Config) { c.ServerPassword = "secret" })
	_, err := dialClassic(t, w, classictest.Config{Username: "carl"})
	if err == nil || !strings.Contains(err.Error(), "WrongServerPW") {
		t.Fatalf("join without the password: %v", err)
	}

	admin := w.admin(t, "root", neoclient.Options{Password: "secret"})
	cert, err := classictest.SelfSignedCert("carl")
	if err != nil {
		t.Fatal(err)
	}
	cl := classicClient(t, w, classictest.Config{Username: "carl", Password: "secret", Certificate: &cert})
	if _, err := admin.WaitUser("carl", wait); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Request(ctx(t), &pb.Kick{Session: cl.Session(), Reason: "go away", Ban: true}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-cl.Done():
	case <-time.After(wait):
		t.Fatal("the banned classic client is still connected")
	}
	if e := cl.Err(); e == nil || !strings.Contains(e.Error(), "go away") {
		t.Fatalf("the classic client was not told why: %v", e)
	}
	_, err = dialClassic(t, w, classictest.Config{Username: "carl", Password: "secret", Certificate: &cert})
	if err == nil || !strings.Contains(err.Error(), "rejected") || !strings.Contains(err.Error(), "banned") {
		t.Fatalf("banned rejoin: %v", err)
	}
}

// The same certificate is the same neo identity across reconnects.
func TestClassicIdentityIsStable(t *testing.T) {
	w := classicWorld(t)
	neo := w.Client(t, "nina")
	cert, err := classictest.SelfSignedCert("carl")
	if err != nil {
		t.Fatal(err)
	}
	fp := func() string {
		cl := classicClient(t, w, classictest.Config{Username: "carl", Certificate: &cert})
		u, err := neo.WaitUser("carl", wait)
		if err != nil {
			t.Fatal(err)
		}
		cl.Close()
		if err := neo.WaitGone("carl", wait); err != nil {
			t.Fatal(err)
		}
		return u.GetFingerprint()
	}
	a, b := fp(), fp()
	if a == "" || a != b {
		t.Fatalf("fingerprints %q and %q", a, b)
	}
}

// A server browser's ping (unencrypted, outside any connection) is
// answered with the version, the user count and the limits.
func TestClassicServerBrowserPing(t *testing.T) {
	w := classicWorld(t)
	w.Client(t, "nina")
	u, err := net.Dial("udp", w.ClassicAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	q := make([]byte, 12)
	binary.LittleEndian.PutUint64(q[4:], 0x1122334455667788)
	buf := make([]byte, 64)
	var n int
	for range 20 { // UDP: retry a lost query
		if _, err := u.Write(q); err != nil {
			t.Fatal(err)
		}
		_ = u.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		if n, err = u.Read(buf); err == nil {
			break
		}
	}
	p, f, err := mumblewire.DecodeUnconnectedPing(buf[:n], mumblewire.ToClient)
	if err != nil || f != mumblewire.FormatLegacy {
		t.Fatalf("reply %x: %v", buf[:n], err)
	}
	if p.Timestamp != 0x1122334455667788 || p.ServerVersion.V1() != bridge.ServerVersion.V1() ||
		p.UserCount != 1 || p.MaxUserCount != w.Config().MaxUsers || p.MaxBandwidthPerUser == 0 {
		t.Fatalf("server info %+v", p)
	}
}

// What the server relays for the classic user's voice is ciphertext like
// any neo client's: the bridge encrypts before the session layer sees it.
func TestClassicVoiceIsEncryptedOnTheServer(t *testing.T) {
	tap := filepath.Join(t.TempDir(), "voicetap")
	t.Setenv(app.VoiceTapEnv, tap)
	w := classicWorld(t)
	neo := e2eeNeo(t, w, "nina")
	cl := classicClient(t, w, classictest.Config{Username: "carl", PingInterval: time.Second})
	if _, err := neo.WaitUser("carl", wait); err != nil {
		t.Fatal(err)
	}
	if err := cl.WaitUDP(ctx(t)); err != nil {
		t.Fatal(err)
	}
	packets := opusStream(t, 20, 25)
	classicTalk(t, cl, 0, 20, packets, 0)
	if _, err := neo.WaitDecrypted(cl.Session(), 20, wait); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(tap)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	seen := 0
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		from, body, ok := strings.Cut(sc.Text(), " ")
		if !ok || from != strconv.Itoa(int(cl.Session())) {
			continue
		}
		b, err := hex.DecodeString(body)
		if err != nil {
			t.Fatal(err)
		}
		seen++
		for _, p := range packets {
			if bytes.Contains(b, p[1:]) {
				t.Fatal("the server relayed the classic user's Opus in the clear")
			}
		}
	}
	if seen < 20 {
		t.Fatalf("the tap saw %d frames from the bridge", seen)
	}
}

// A classic client and its neo session both stay connected well past
// every timeout (neo's 60 s without control traffic, murmur's 30 s).
func TestClassicStaysConnected(t *testing.T) {
	if testing.Short() {
		t.Skip("70 s")
	}
	w := classicWorld(t)
	neo := e2eeNeo(t, w, "nina")
	cl := classicClient(t, w, classictest.Config{Username: "carl"}) // 5 s pings, as Mumble
	if err := cl.WaitUDP(ctx(t)); err != nil {
		t.Fatal(err)
	}
	if _, err := neo.WaitUser("carl", wait); err != nil {
		t.Fatal(err)
	}
	// The neo peer keeps itself alive as the web client does (neoclient
	// does not ping on its own); the bridge must do the same unaided.
	end := time.Now().Add(70 * time.Second)
	for time.Now().Before(end) {
		if _, err := neo.Ping(ctx(t)); err != nil {
			t.Fatalf("neo peer: %v", err)
		}
		time.Sleep(10 * time.Second)
	}
	if err := cl.Err(); err != nil {
		t.Fatalf("the classic client was disconnected: %v", err)
	}
	if neo.UserNamed("carl") == nil {
		t.Fatal("the classic user's neo session was removed")
	}
	if !cl.UDPWorking() {
		t.Fatal("UDP stopped working")
	}
	if st := cl.Stats(); st.Server == nil || st.Server.GetGood() == 0 {
		t.Fatalf("the server reports no good UDP packets: %+v", st.Server)
	}
	baseline := len(neo.Decrypted(cl.Session()))
	classicTalk(t, cl, 0, 20, opusStream(t, 20, 10), 0)
	if _, err := neo.WaitDecrypted(cl.Session(), baseline, wait); err != nil {
		t.Fatal(err)
	}
}
