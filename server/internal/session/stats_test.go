package session_test

import (
	"net/netip"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestPingPongOverQUIC checks Pong against a real QUIC connection: the echo,
// the server clock, the datagram counter and QUIC's RTT.
func TestPingPongOverQUIC(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))

	// Loopback voice so the server counts some datagrams.
	for i := 0; i < 3; i++ {
		if err := alice.SendProbe(wire.TargetLoopback); err != nil {
			t.Fatal(err)
		}
	}
	alice.AwaitProbe(t, alice.Session(), 1, 5*time.Second)

	before := time.Now()
	sent := uint64(before.UnixMicro())
	p, err := neoclient.Call[*pb.Pong](ctxT(t), alice, &pb.Ping{ClientTimeUs: sent, DgramRecv: 3})
	if err != nil {
		t.Fatal(err)
	}
	if p.ClientTimeUs != sent {
		t.Fatalf("client_time_us %d, want %d", p.ClientTimeUs, sent)
	}
	srv := time.UnixMicro(int64(p.ServerTimeUs))
	if srv.Before(before.Add(-time.Second)) || srv.After(time.Now().Add(time.Second)) {
		t.Fatalf("server_time_us %v not near %v", srv, before)
	}
	if p.DgramRecv < 1 || p.DgramRecv > 3 {
		t.Fatalf("dgram_recv %d, want 1..3", p.DgramRecv)
	}
	if p.QuicRttUs == 0 || p.QuicRttUs > uint32(time.Second/time.Microsecond) {
		t.Fatalf("quic_rtt_us %d", p.QuicRttUs)
	}

	// UserStats for yourself carries that Ping back as from_client.
	us, err := neoclient.Call[*pb.UserStats](ctxT(t), alice, &pb.UserStatsGet{})
	if err != nil {
		t.Fatal(err)
	}
	if us.FromClient.GetClientTimeUs() != sent || us.FromClient.GetDgramRecv() != 3 {
		t.Fatalf("from_client %v", us.FromClient)
	}
	if us.FromServer.GetDgramRecv() < 1 || us.FromServer.GetQuicRttUs() == 0 {
		t.Fatalf("from_server %v", us.FromServer)
	}
}

// TestUserStatsOverQUIC checks what a peer sees versus the user itself.
func TestUserStatsOverQUIC(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	o := s.opts("alice", 1)
	o.ClientName, o.ClientVersion, o.OS = "neo-test", "9.9", "TestOS"
	alice := neoclient.Join(t, s.url, o)
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))

	self, err := neoclient.Call[*pb.UserStats](ctxT(t), alice, &pb.UserStatsGet{})
	if err != nil {
		t.Fatal(err)
	}
	if self.Session != alice.Session() || self.Fingerprint != string(alice.Fingerprint()) ||
		self.ClientName != "neo-test" || self.ClientVersion != "9.9" || self.Os != "TestOS" {
		t.Fatalf("self: %v", self)
	}
	if a, ok := netip.AddrFromSlice(self.Address); !ok || a != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("self address %v", self.Address)
	}

	peer, err := neoclient.Call[*pb.UserStats](ctxT(t), bob, &pb.UserStatsGet{Session: alice.Session()})
	if err != nil {
		t.Fatal(err)
	}
	if peer.Session != alice.Session() || peer.Fingerprint != "" || peer.ClientName != "" || peer.Address != nil {
		t.Fatalf("peer sees details: %v", peer)
	}
	if peer.FromServer == nil {
		t.Fatal("peer in the same channel should see link stats")
	}

	if _, err := neoclient.Call[*pb.UserStats](ctxT(t), bob, &pb.UserStatsGet{Session: 9999}); neoclient.CodeOf(err) != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", err)
	}
}

// TestPluginDataOverQUIC checks delivery, limits and the plugin rate bucket.
func TestPluginDataOverQUIC(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, _ *session.Options) { c.PluginMessageLimit = 1; c.PluginMessageBurst = 2 })
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	carol := neoclient.Join(t, s.url, s.opts("carol", 3))
	if _, err := alice.WaitUser("carol", 5*time.Second); err != nil {
		t.Fatal(err)
	}

	send := &pb.PluginDataSend{Receivers: []uint32{bob.Session(), alice.Session()}, DataId: "pos", Data: []byte("xyz")}
	if _, err := alice.Request(ctxT(t), send); err != nil {
		t.Fatal(err)
	}
	pd := neoclient.Await[*pb.PluginData](t, bob, 5*time.Second, nil)
	if pd.Sender != alice.Session() || pd.DataId != "pos" || string(pd.Data) != "xyz" {
		t.Fatalf("bob got %v", pd)
	}
	neoclient.ExpectNone[*pb.PluginData](t, alice, 200*time.Millisecond, nil)
	neoclient.ExpectNone[*pb.PluginData](t, carol, 0, nil)

	// Too long (checked by the actor). This uses the second burst token.
	big := &pb.PluginDataSend{Receivers: []uint32{bob.Session()}, DataId: "pos", Data: make([]byte, 1001)}
	if _, err := alice.Request(ctxT(t), big); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("oversize: %v", err)
	}

	// The bucket is empty now.
	var limited bool
	for i := 0; i < 3 && !limited; i++ {
		_, err := alice.Request(ctxT(t), send)
		limited = neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED
	}
	if !limited {
		t.Fatal("plugin data never rate limited")
	}
	// Ping and text are on other buckets.
	if _, err := alice.Ping(ctxT(t)); err != nil {
		t.Fatalf("ping while plugin-limited: %v", err)
	}
	if err := alice.Chat(ctxT(t), "still here"); err != nil {
		t.Fatalf("text while plugin-limited: %v", err)
	}
}

// TestPositionalContext checks the positional plumbing end to end: a
// position reaches a listener in the same plugin_context and is stripped
// for one in another context.
func TestPositionalContext(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	carol := neoclient.Join(t, s.url, s.opts("carol", 3))
	if _, err := alice.WaitUser("carol", 5*time.Second); err != nil {
		t.Fatal(err)
	}
	setCtx := func(c *neoclient.Client, ctx string) {
		t.Helper()
		if _, err := c.Request(ctxT(t), &pb.UserStateChange{PluginContext: []byte(ctx)}); err != nil {
			t.Fatal(err)
		}
	}
	setCtx(alice, "game\x00map1")
	setCtx(bob, "game\x00map1")
	setCtx(carol, "game\x00map2")

	pos := wire.Position{1, 5, 2, 27: 9} // a sealed position: opaque bytes
	var bobFrame neoclient.AudioFrame
	deadline := time.Now().Add(5 * time.Second)
	for n, seq := 0, uint16(0); ; n, seq = n+1, seq+2 {
		if time.Now().After(deadline) {
			t.Fatal("bob never got a positional frame")
		}
		if err := alice.SendVoice(wire.TargetNormal, seq, voiceprobe.Frame(1, uint32(n)), neoclient.VoiceFlags{Pos: &pos}); err != nil {
			t.Fatal(err)
		}
		if f, err := bob.WaitAudio(alice.Session(), 20*time.Millisecond); err == nil && f.HasPos {
			bobFrame = f
			break
		}
	}
	if bobFrame.Pos != pos {
		t.Fatalf("bob got position %+v, want %+v", bobFrame.Pos, pos)
	}

	// Carol hears alice (same channel) but without the position. Send a few
	// more frames now that routing is settled and inspect what carol got.
	base := carol.AudioCount(alice.Session())
	for i := 0; i < 5; i++ {
		if err := alice.SendVoice(wire.TargetNormal, uint16(1000+2*i), voiceprobe.Frame(1, uint32(100+i)), neoclient.VoiceFlags{Pos: &pos}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := carol.WaitNewAudio(alice.Session(), base, 5*time.Second); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	frames := carol.Frames(alice.Session())
	if len(frames) == 0 {
		t.Fatal("carol got no frames")
	}
	for _, f := range frames {
		if f.HasPos {
			t.Fatalf("carol (other context) got a position: %+v", f)
		}
	}
	// Bob's later frames all keep it.
	for _, f := range bob.Frames(alice.Session()) {
		if f.Seq >= 1000 && (!f.HasPos || f.Pos != pos) {
			t.Fatalf("bob frame without position: %+v", f)
		}
	}
}

// TestVoiceLossAndBandwidth: the server counts sequence gaps in a sender's
// datagrams as lost (20 ms frames advance seq by 2; a new spurt after a
// terminator starts anywhere) and reports its inbound voice byte rate.
func TestVoiceLossAndBandwidth(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	send := func(seq uint16, term bool) {
		t.Helper()
		payload := voiceprobe.Terminator()
		if !term {
			payload = voiceprobe.Frame(1, uint32(seq))
		}
		if err := alice.SendVoice(wire.TargetLoopback, seq, payload, neoclient.VoiceFlags{Terminator: term}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond) // keep loopback datagrams in order
	}
	// 0 2 4 [6 8 lost] 10 12, terminator (twice), new spurt at 1000.
	for _, seq := range []uint16{0, 2, 4, 10, 12} {
		send(seq, false)
	}
	send(14, true)
	send(14, true)
	for _, seq := range []uint16{1000, 1002, 1004} {
		send(seq, false)
	}
	if _, err := alice.WaitNewAudio(alice.Session(), 9, 5*time.Second); err != nil {
		t.Fatalf("loopback frames: %d of 10 (%v)", alice.AudioCount(alice.Session()), err)
	}
	us, err := neoclient.Call[*pb.UserStats](ctxT(t), alice, &pb.UserStatsGet{})
	if err != nil {
		t.Fatal(err)
	}
	if got := us.FromServer.GetDgramLost(); got != 2 {
		t.Fatalf("dgram_lost %d, want 2", got)
	}
	if us.FromServer.GetDgramRecv() != 10 {
		t.Fatalf("dgram_recv %d, want 10", us.FromServer.GetDgramRecv())
	}
	if us.Bandwidth == 0 {
		t.Fatal("bandwidth 0 right after sending voice")
	}
}
