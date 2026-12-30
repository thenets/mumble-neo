package classictest_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestServerBinaryClassic points classictest (proven against murmur in
// murmur_test.go) and a neo client at a mumble-neo server binary's classic
// Mumble gateway: the Go server or the Rust port (core/neo-server), whichever
// NEO_SERVER_BIN names. It is skipped unless NEO_SERVER_BIN is set:
//
//	NEO_SERVER_BIN=/path/to/mumble-neo go test -count=1 -v ./internal/mumble/classictest/ -run TestServerBinaryClassic
//
// The binary runs on free loopback ports with a fresh data directory and is
// killed when the test ends (passed, failed or timed out). Each check is a
// subtest, so a run reports every one.

const crossWait = 10 * time.Second

// lockedBuffer collects the server's output.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// freeBothPort is a loopback port free for both TCP and UDP.
func freeBothPort(t *testing.T) int {
	t.Helper()
	for range 100 {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		p := l.Addr().(*net.TCPAddr).Port
		u, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: p})
		l.Close()
		if err == nil {
			u.Close()
			return p
		}
	}
	t.Fatal("no port free for TCP and UDP")
	return 0
}

type binServer struct {
	https, classic string
	log            *lockedBuffer
	stop           func() error
	wait           func() error
}

// startBinary runs the server binary, with extra flags after the usual ones,
// and waits for both of its ports.
func startBinary(t *testing.T, bin string, extra ...string) *binServer {
	t.Helper()
	httpsPort, classicPort := freeBothPort(t), freeBothPort(t)
	s := &binServer{
		https:   "127.0.0.1:" + strconv.Itoa(httpsPort),
		classic: "127.0.0.1:" + strconv.Itoa(classicPort),
		log:     &lockedBuffer{},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	args := append([]string{
		"-listen", s.https,
		"-mumble-classic-listen", s.classic,
		"-data-dir", t.TempDir(),
		"-server-name", "cross-test",
	}, extra...)
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdout, cmd.Stderr = s.log, s.log
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	exited := make(chan struct{})
	var waitErr error
	go func() { waitErr = cmd.Wait(); close(exited) }()
	s.stop = func() error { return cmd.Process.Signal(os.Interrupt) }
	s.wait = func() error {
		select {
		case <-exited:
			return waitErr
		case <-time.After(crossWait):
			return fmt.Errorf("server did not exit after the shutdown signal")
		}
	}
	t.Cleanup(func() {
		cancel() // kills the process
		<-exited
		if t.Failed() {
			t.Logf("server output:\n%s", s.log.String())
		}
	})
	deadline := time.Now().Add(30 * time.Second)
	for {
		select {
		case <-exited:
			t.Fatalf("the server exited early:\n%s", s.log.String())
		default:
		}
		if up(s.https) && up(s.classic) {
			return s
		}
		if time.Now().After(deadline) {
			t.Fatalf("the server did not come up:\n%s", s.log.String())
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func up(addr string) bool {
	c, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func crossCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), crossWait)
	t.Cleanup(cancel)
	return ctx
}

// crossTone is a 440 Hz sine, n samples from sample offset.
func crossTone(offset, n int) []int16 {
	pcm := make([]int16, n)
	for i := range pcm {
		pcm[i] = int16(0.3 * 32767 * math.Sin(2*math.Pi*440*float64(offset+i)/48000))
	}
	return pcm
}

// crossOpus encodes count packets of ms milliseconds of the tone.
func crossOpus(t *testing.T, ms, count int) [][]byte {
	t.Helper()
	codec, err := opusnorm.NewCodec(40000)
	if err != nil {
		t.Fatal(err)
	}
	defer codec.Close()
	n := ms * 48
	out := make([][]byte, count)
	for i := range out {
		if out[i], err = codec.Encode(crossTone(i*n, n)); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

// talk sends a paced talk spurt from a classic client, the last packet
// carrying the terminator, and returns the path the packets took.
func talk(t *testing.T, c *classictest.Client, ms int, packets [][]byte, frame uint64) classictest.Path {
	t.Helper()
	var path classictest.Path
	tick := time.NewTicker(time.Duration(ms) * time.Millisecond)
	defer tick.Stop()
	for i, p := range packets {
		var err error
		path, err = c.SendAudio(mumblewire.Audio{FrameNumber: frame, Opus: p, Terminator: i == len(packets)-1})
		if err != nil {
			t.Fatalf("classic send: %v", err)
		}
		frame += uint64(ms / 10)
		<-tick.C
	}
	return path
}

// hear collects the voice a classic client receives from sender until want
// packets arrived, a terminator among them.
func hear(t *testing.T, c *classictest.Client, sender uint32, want int) []classictest.Received {
	t.Helper()
	var got []classictest.Received
	deadline := time.After(crossWait)
	for {
		select {
		case r := <-c.Audio():
			if r.Sender != sender {
				continue
			}
			got = append(got, r)
			if len(got) >= want && r.Terminator {
				return got
			}
		case <-deadline:
			t.Fatalf("the classic client got %d voice packets from session %d, want %d and a terminator", len(got), sender, want)
		}
	}
}

func drain(c *classictest.Client) {
	for {
		select {
		case <-c.Audio():
		default:
			return
		}
	}
}

// decodes checks that every non-terminator packet is 20 ms of Opus.
func decodes(t *testing.T, got []classictest.Received) int {
	t.Helper()
	codec, err := opusnorm.NewCodec(0)
	if err != nil {
		t.Fatal(err)
	}
	defer codec.Close()
	n := 0
	for i, r := range got {
		if r.Terminator {
			continue
		}
		pcm, err := codec.Decode(r.Opus)
		if err != nil || len(pcm) != 960 {
			t.Fatalf("packet %d decodes to %d samples (%v)", i, len(pcm), err)
		}
		n++
	}
	return n
}

// neoSpurt sends encrypted 20 ms frames from a neo client, then the
// terminator twice.
func neoSpurt(t *testing.T, c *neoclient.Client, seq uint16, packets [][]byte) {
	t.Helper()
	for _, p := range packets {
		for range 100 {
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

func dialCross(t *testing.T, s *binServer, cfg classictest.Config) *classictest.Client {
	t.Helper()
	cfg.Addr = s.classic
	if cfg.PingInterval == 0 {
		cfg.PingInterval = time.Second
	}
	c, err := classictest.Dial(crossCtx(t), cfg)
	if err != nil {
		t.Fatalf("classic %s: %v", cfg.Username, err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestServerBinaryClassic(t *testing.T) {
	bin := os.Getenv("NEO_SERVER_BIN")
	if bin == "" {
		t.Skip("NEO_SERVER_BIN is not set")
	}
	t.Logf("server binary: %s", bin)

	t.Run("help_lists_classic_flags", func(t *testing.T) {
		out, err := exec.Command(bin, "-h").CombinedOutput()
		if code := exitCode(err); code != 0 {
			t.Fatalf("-h exited %d: %v", code, err)
		}
		if !strings.Contains(string(out), "-mumble-classic-listen") {
			t.Fatalf("-h does not list -mumble-classic-listen:\n%s", out)
		}
	})

	// A neo admin (by fingerprint) reads the status window with the classic
	// clients connected.
	adminKey, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	adminSPKI, err := identity.MarshalPublicKey(&adminKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	s := startBinary(t, bin, "-admin-fingerprints", string(identity.Fingerprint(adminSPKI)))
	t.Logf("https %s, classic %s", s.https, s.classic)

	aliceCert, err := classictest.SelfSignedCert("alice")
	if err != nil {
		t.Fatal(err)
	}
	bobCert, err := classictest.SelfSignedCert("bob")
	if err != nil {
		t.Fatal(err)
	}
	bobTexts := make(chan *mumblepb.TextMessage, 16)
	aliceTexts := make(chan *mumblepb.TextMessage, 16)
	texts := func(ch chan *mumblepb.TextMessage) func(mumblewire.MessageType, proto.Message) {
		return func(_ mumblewire.MessageType, m proto.Message) {
			if tm, ok := m.(*mumblepb.TextMessage); ok {
				select {
				case ch <- tm:
				default:
				}
			}
		}
	}
	// The two classic clients live for the whole test (dialled here, not in
	// a subtest, whose cleanup would close them).
	alice, aliceErr := classictest.Dial(crossCtx(t), classictest.Config{
		Addr: s.classic, Username: "alice", Certificate: &aliceCert,
		PingInterval: time.Second, OnMessage: texts(aliceTexts),
	})
	bob, bobErr := classictest.Dial(crossCtx(t), classictest.Config{
		Addr: s.classic, Username: "bob", Certificate: &bobCert,
		PingInterval: time.Second, OnMessage: texts(bobTexts),
	})
	for _, c := range []*classictest.Client{alice, bob} {
		if c != nil {
			t.Cleanup(func() { c.Close() })
		}
	}

	if !t.Run("tls_version_authenticate_serversync", func(t *testing.T) {
		if aliceErr != nil || bobErr != nil {
			t.Fatalf("classic join: alice %v, bob %v", aliceErr, bobErr)
		}
		for _, c := range []*classictest.Client{alice, bob} {
			if c.Session() == 0 || c.ServerSync() == nil {
				t.Fatalf("no session or ServerSync: session %d", c.Session())
			}
			if c.ServerVersion() != mumblewire.MakeVersion(1, 5, 735) || c.Format() != mumblewire.FormatProtobuf {
				t.Fatalf("server version %s, format %s", c.ServerVersion(), c.Format())
			}
		}
		t.Logf("alice session %d, bob session %d, ServerSync max_bandwidth %d", alice.Session(), bob.Session(), alice.ServerSync().GetMaxBandwidth())
	}) {
		t.Fatal("no classic clients: the other checks cannot run")
	}

	t.Run("legacy_udp_format_for_a_1_4_client", func(t *testing.T) {
		c := dialCross(t, s, classictest.Config{Username: "carl", Version: mumblewire.MakeVersion(1, 4, 287)})
		if c.Format() != mumblewire.FormatLegacy || c.Session() == 0 {
			t.Fatalf("format %s, session %d", c.Format(), c.Session())
		}
	})

	t.Run("channel_and_user_lists", func(t *testing.T) {
		if ch := alice.Channels()[0]; ch == nil {
			t.Fatal("no root channel")
		}
		bu, err := alice.WaitUser(crossCtx(t), "bob")
		if err != nil {
			t.Fatal(err)
		}
		if bu.GetSession() != bob.Session() || bu.GetHash() == "" {
			t.Fatalf("alice's view of bob: %v", bu)
		}
		au, err := bob.WaitUser(crossCtx(t), "alice")
		if err != nil {
			t.Fatal(err)
		}
		if au.GetSession() != alice.Session() {
			t.Fatalf("bob's view of alice: %v", au)
		}
	})

	t.Run("linked_channels_in_classic_snapshots", func(t *testing.T) {
		admin, err := neoclient.Dial(crossCtx(t), "wss://"+s.https+"/neo/v1/ws", neoclient.Options{
			Name: "link-admin", Key: adminKey, InsecureSkipVerify: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer admin.Close()
		create := func(name string) uint32 {
			t.Helper()
			sm, err := admin.Request(crossCtx(t), &pb.ChannelCreate{Name: name})
			if err != nil || sm.GetResult().GetChannelId() == 0 {
				t.Fatalf("create %s: %v (%v)", name, sm, err)
			}
			return sm.GetResult().GetChannelId()
		}
		left, right := create("Link left"), create("Link right")
		if sm, err := admin.Request(crossCtx(t), &pb.ChannelUpdate{ChannelId: left, LinksAdd: []uint32{right}}); err != nil || sm.GetResult() == nil || sm.GetResult().GetCode() != pb.Code_CODE_OK {
			t.Fatalf("link %d and %d: %v (%v)", left, right, sm, err)
		}
		peer := dialCross(t, s, classictest.Config{Username: "link-observer"})
		channels := peer.Channels()
		for from, to := range map[uint32]uint32{left: right, right: left} {
			links := channels[from].GetLinks()
			if len(links) != 1 || links[0] != to {
				t.Fatalf("channel %d links = %v, want [%d]", from, links, to)
			}
		}
	})

	t.Run("same_certificate_same_identity", func(t *testing.T) {
		daveCert, err := classictest.SelfSignedCert("dave")
		if err != nil {
			t.Fatal(err)
		}
		hashOf := func(c *classictest.Client) string {
			u := c.Users()[c.Session()]
			if u == nil {
				t.Fatal("no own UserState")
			}
			return u.GetHash()
		}
		d1, err := classictest.Dial(crossCtx(t), classictest.Config{Addr: s.classic, Username: "dave", Certificate: &daveCert})
		if err != nil {
			t.Fatal(err)
		}
		h1 := hashOf(d1)
		d1.Close()
		// The server notices the departure; then the same certificate again.
		if err := alice.Wait(crossCtx(t), func(c *classictest.Client) bool {
			for _, u := range c.Users() {
				if u.GetName() == "dave" {
					return false
				}
			}
			return true
		}); err != nil {
			t.Fatal(err)
		}
		d2 := dialCross(t, s, classictest.Config{Username: "dave", Certificate: &daveCert})
		guest := dialCross(t, s, classictest.Config{Username: "guest"})
		if h2 := hashOf(d2); h2 != h1 || h1 == "" {
			t.Fatalf("identity %q then %q", h1, h2)
		}
		if hashOf(guest) == h1 {
			t.Fatal("a guest got the certificate's identity")
		}
	})

	t.Run("text_message_between_classic_clients", func(t *testing.T) {
		if err := alice.Send(&mumblepb.TextMessage{Session: []uint32{bob.Session()}, Message: proto.String("<b>hello</b> bob &amp; co")}); err != nil {
			t.Fatal(err)
		}
		select {
		case tm := <-bobTexts:
			if tm.GetActor() != alice.Session() || tm.GetMessage() != "<b>hello</b> bob &amp; co" {
				t.Fatalf("bob got %q from %d", tm.GetMessage(), tm.GetActor())
			}
			t.Logf("bob got %q", tm.GetMessage())
		case <-time.After(crossWait):
			t.Fatal("bob got no text message")
		}
	})

	t.Run("queued_classic_text_arrives_in_order", func(t *testing.T) {
		// The preceding message spent one of this sender's five default burst tokens.
		const count = 4
		for i := range count {
			if err := alice.Send(&mumblepb.TextMessage{
				Session: []uint32{bob.Session()}, Message: proto.String(fmt.Sprintf("queued %02d", i)),
			}); err != nil {
				t.Fatal(err)
			}
		}
		ctx := crossCtx(t)
		for i := range count {
			select {
			case tm := <-bobTexts:
				if tm.GetActor() != alice.Session() || tm.GetMessage() != fmt.Sprintf("queued %02d", i) {
					t.Fatalf("message %d arrived with actor %d and body %q", i, tm.GetActor(), tm.GetMessage())
				}
			case <-ctx.Done():
				t.Fatalf("missing message %d: %v", i, ctx.Err())
			}
		}
	})

	t.Run("udp_crypt_ping_both_clients", func(t *testing.T) {
		for _, c := range []*classictest.Client{alice, bob} {
			if err := c.WaitUDP(crossCtx(t)); err != nil {
				t.Fatalf("UDP never answered: %v", err)
			}
			rtt, err := c.PingUDP(crossCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("session %d: UDP ping echoed in %v", c.Session(), rtt)
		}
	})

	sent := crossOpus(t, 20, 25) // 500 ms of speech
	frame := uint64(1000)

	t.Run("voice_udp_alice_to_bob", func(t *testing.T) {
		drain(bob)
		if path := talk(t, alice, 20, sent, frame); path != classictest.PathUDP {
			t.Fatalf("alice sent over %s, want UDP", path)
		}
		frame += 100
		got := hear(t, bob, alice.Session(), 20)
		for i, r := range got {
			if r.Via != classictest.PathUDP {
				t.Fatalf("packet %d came over %s, want UDP", i, r.Via)
			}
			if i > 0 && r.FrameNumber <= got[i-1].FrameNumber {
				t.Fatalf("frame numbers went %d -> %d", got[i-1].FrameNumber, r.FrameNumber)
			}
		}
		t.Logf("bob received %d packets (%d decoded 20 ms frames) over UDP", len(got), decodes(t, got))
	})

	t.Run("voice_udp_bob_to_alice", func(t *testing.T) {
		drain(alice)
		if path := talk(t, bob, 20, sent, frame); path != classictest.PathUDP {
			t.Fatalf("bob sent over %s, want UDP", path)
		}
		frame += 100
		got := hear(t, alice, bob.Session(), 20)
		for i, r := range got {
			if r.Via != classictest.PathUDP {
				t.Fatalf("packet %d came over %s, want UDP", i, r.Via)
			}
		}
		t.Logf("alice received %d packets (%d decoded 20 ms frames) over UDP", len(got), decodes(t, got))
	})

	t.Run("voice_tcp_tunnel_when_udp_blocked", func(t *testing.T) {
		if err := alice.SetTunnel(true); err != nil {
			t.Fatal(err)
		}
		if err := alice.SyncTCP(crossCtx(t)); err != nil {
			t.Fatal(err)
		}
		drain(bob)
		if path := talk(t, alice, 20, sent, frame); path != classictest.PathTunnel {
			t.Fatalf("alice sent over %s with the tunnel on", path)
		}
		frame += 100
		got := hear(t, bob, alice.Session(), 20)
		t.Logf("bob received %d packets from tunnelled alice (%d decoded)", len(got), decodes(t, got))
		drain(alice)
		talk(t, bob, 20, sent, frame)
		frame += 100
		got = hear(t, alice, bob.Session(), 20)
		for i, r := range got {
			if r.Via != classictest.PathTunnel {
				t.Fatalf("packet %d came over %s with the tunnel on", i, r.Via)
			}
		}
		t.Logf("alice received %d packets through the TCP tunnel (%d decoded)", len(got), decodes(t, got))
		if err := alice.SetTunnel(false); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("voice_survives_rejected_opus_conversion", func(t *testing.T) {
		for _, c := range []*classictest.Client{alice, bob} {
			if err := c.SetTunnel(true); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = c.SetTunnel(false) })
			if err := c.SyncTCP(crossCtx(t)); err != nil {
				t.Fatal(err)
			}
		}
		drain(bob)
		long := crossOpus(t, 60, 2)
		marker := crossOpus(t, 20, 1)[0]
		// The malformed Opus packet has a valid tunnel envelope. Its code 2
		// header declares a first frame longer than the remaining payload.
		for _, a := range []mumblewire.Audio{
			{FrameNumber: frame, Opus: long[0]},
			{FrameNumber: frame + 6, Opus: []byte{0x5a, 200, 1}},
			{FrameNumber: frame + 6, Opus: long[1]},
			{FrameNumber: frame + 12, Opus: marker, Terminator: true},
		} {
			if path, err := alice.SendAudio(a); err != nil || path != classictest.PathTunnel {
				t.Fatalf("classic send at %d over %s: %v", a.FrameNumber, path, err)
			}
		}
		frame += 100
		got := hear(t, bob, alice.Session(), 8)
		if n := decodes(t, got); n != 7 {
			t.Fatalf("decoded %d frames, want 7", n)
		}
		if !bytes.Equal(got[6].Opus, marker) {
			t.Fatal("the intact voice packet after the failed conversion did not arrive")
		}
		if err := alice.SyncTCP(crossCtx(t)); err != nil {
			t.Fatalf("speaker's original connection stopped responding: %v", err)
		}
	})

	t.Run("neo_client_and_classic_clients_see_each_other", func(t *testing.T) {
		neo, err := neoclient.Dial(crossCtx(t), "wss://"+s.https+"/neo/v1/ws", neoclient.Options{
			Name: "nina", InsecureSkipVerify: true, E2ee: &e2eeclient.Options{},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer neo.Close()
		cu, err := neo.WaitUser("alice", crossWait)
		if err != nil {
			t.Fatal(err)
		}
		if !cu.GetBridged() || cu.Session != alice.Session() {
			t.Fatalf("neo view of alice: bridged=%v session %d (classic says %d)", cu.GetBridged(), cu.Session, alice.Session())
		}
		nu, err := alice.WaitUser(crossCtx(t), "nina")
		if err != nil {
			t.Fatal(err)
		}
		if nu.GetSession() != neo.Session() {
			t.Fatalf("classic view of nina: %v", nu)
		}

		// Text, neo -> classic (Markdown to HTML).
		if err := neo.Chat(crossCtx(t), "hi **alice**"); err != nil {
			t.Fatal(err)
		}
		select {
		case tm := <-aliceTexts:
			if tm.GetMessage() != "hi <b>alice</b>" || tm.GetActor() != neo.Session() {
				t.Fatalf("alice got %q from %d", tm.GetMessage(), tm.GetActor())
			}
		case <-time.After(crossWait):
			t.Fatal("alice got no text message from nina")
		}

		// Voice, classic -> neo: decrypted by the neo client.
		baseline := len(neo.Decrypted(alice.Session()))
		talk(t, alice, 20, sent, frame)
		frame += 100
		var opened []e2eeclient.Opened
		deadline := time.Now().Add(crossWait)
		for {
			opened = neo.Decrypted(alice.Session())[baseline:]
			if len(opened) > 0 && opened[len(opened)-1].Terminator {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("nina decrypted %d frames from alice and no terminator", len(opened))
			}
			time.Sleep(10 * time.Millisecond)
		}
		frames := 0
		for _, o := range opened {
			if !o.Terminator {
				frames++
			}
		}
		if frames < 20 {
			t.Fatalf("nina decrypted %d frames of %d", frames, len(sent))
		}
		t.Logf("nina decrypted %d frames from alice", frames)

		// Voice, neo -> classic: the Opus unchanged.
		drain(alice)
		neoSpurt(t, neo, 500, sent)
		got := hear(t, alice, neo.Session(), len(sent))
		same := 0
		for i, r := range got {
			if i < len(sent) && bytes.Equal(r.Opus, sent[i]) {
				same++
			}
		}
		if same < len(sent)-2 {
			t.Fatalf("alice got %d of %d packets unchanged", same, len(sent))
		}
		t.Logf("alice received %d packets from nina, %d byte-identical", len(got), same)
	})

	// The status window and user statistics an admin reads show the classic
	// clients as bridged sessions of the classic transport, with the traffic
	// they made above (Go: handle_status.go, monitor fill.go, stats_support.go).
	t.Run("admin_status_shows_the_bridged_classic_sessions", func(t *testing.T) {
		ada, err := neoclient.Dial(crossCtx(t), "wss://"+s.https+"/neo/v1/ws", neoclient.Options{
			Name: "ada", Key: adminKey, InsecureSkipVerify: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer ada.Close()
		classic := map[uint32]string{alice.Session(): "alice", bob.Session(): "bob"}
		var st *pb.ServerStatus
		deadline := time.Now().Add(crossWait)
		for {
			sm, err := ada.Request(crossCtx(t), &pb.ServerStatusGet{})
			if err != nil {
				t.Fatal(err)
			}
			st = sm.GetServerStatus()
			if st == nil {
				t.Fatalf("no ServerStatus: %v", sm)
			}
			rows := 0
			for _, r := range st.GetNetwork().GetSessions() {
				if _, ok := classic[r.GetSession()]; ok && r.GetInTotal() > 0 && r.GetOutTotal() > 0 {
					rows++
				}
			}
			if rows == len(classic) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("classic sessions with traffic in the status: %d of %d: %v", rows, len(classic), st.GetNetwork().GetSessions())
			}
			time.Sleep(200 * time.Millisecond)
		}
		ov := st.GetOverview()
		if ov.GetSessionsClassic() != 2 || ov.GetUsers() != 3 {
			t.Fatalf("overview: %d classic sessions, %d users (want 2, 3): %v", ov.GetSessionsClassic(), ov.GetUsers(), ov)
		}
		for _, r := range st.GetNetwork().GetSessions() {
			name, ok := classic[r.GetSession()]
			if !ok {
				continue
			}
			if r.GetTransport() != pb.SessionTransport_SESSION_TRANSPORT_CLASSIC || r.GetName() != name {
				t.Fatalf("status row of %s: transport %v, name %q", name, r.GetTransport(), r.GetName())
			}
			t.Logf("status row %s: transport %v, in %d B, out %d B", name, r.GetTransport(), r.GetInTotal(), r.GetOutTotal())
		}
		sm, err := ada.Request(crossCtx(t), &pb.UserStatsGet{Session: alice.Session()})
		if err != nil {
			t.Fatal(err)
		}
		us := sm.GetUserStats()
		if us.GetTransport() != pb.SessionTransport_SESSION_TRANSPORT_CLASSIC {
			t.Fatalf("user stats of alice: transport %v: %v", us.GetTransport(), us)
		}
	})

	t.Run("server_browser_ping", func(t *testing.T) {
		u, err := net.Dial("udp", s.classic)
		if err != nil {
			t.Fatal(err)
		}
		defer u.Close()
		q := make([]byte, 12)
		binary.LittleEndian.PutUint64(q[4:], 42)
		if _, err := u.Write(q); err != nil {
			t.Fatal(err)
		}
		_ = u.SetReadDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 128)
		n, err := u.Read(buf)
		if err != nil {
			t.Fatal(err)
		}
		p, f, err := mumblewire.DecodeUnconnectedPing(buf[:n], mumblewire.ToClient)
		if err != nil || f != mumblewire.FormatLegacy || p.Timestamp != 42 || p.UserCount < 2 || p.MaxUserCount == 0 {
			t.Fatalf("reply %+v format %s: %v", p, f, err)
		}
		t.Logf("server browser ping: version %s, %d users of %d, %d bit/s", p.ServerVersion, p.UserCount, p.MaxUserCount, p.MaxBandwidthPerUser)
	})

	t.Run("still_connected", func(t *testing.T) {
		for _, c := range []*classictest.Client{alice, bob} {
			if err := c.SyncTCP(crossCtx(t)); err != nil {
				t.Fatalf("session %d: %v", c.Session(), err)
			}
			st := c.Stats()
			t.Logf("session %d stats: %s", c.Session(), fmt.Sprintf("%+v", st))
		}
	})
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode()
	}
	return -1
}
