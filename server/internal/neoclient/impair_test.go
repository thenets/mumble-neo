package neoclient_test

import (
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neoclient/internal/fakeserver"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestThroughLossyLink: a client behind 10% loss with jitter joins, keeps
// its control stream whole, and its voice reaches a direct listener at about
// the rate one lossy crossing allows.
func TestThroughLossyLink(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{})
	p := netimpair.Start(t, s.Addr, netimpair.Config{Loss: 0.10, Latency: 15 * time.Millisecond, Jitter: 10 * time.Millisecond})

	o := opts(s, "lossy", 1)
	a := neoclient.Join(t, "https://"+p.Addr+"/neo/v1", o)
	b := neoclient.Join(t, s.URL, opts(s, "direct", 2))
	if _, err := a.WaitUser("direct", wait); err != nil {
		t.Fatal(err)
	}

	// Every control message arrives (QUIC retransmits stream data).
	for i := 0; i < 20; i++ {
		if err := a.Chat(ctx(t), "msg"); err != nil {
			t.Fatalf("chat %d: %v", i, err)
		}
	}
	deadline := time.Now().Add(wait)
	for neoclient.Count(b, func(m *pb.TextMessage) bool { return strings.Contains(m.Message, "msg") }) < 20 {
		if time.Now().After(deadline) {
			t.Fatal("control messages lost")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 3 s of voice at 50 frames/s.
	a.StartAudio(wire.TargetNormal)
	time.Sleep(3 * time.Second)
	a.StopAudio()
	got := b.SettledFrom(a.Session(), 3*time.Second)
	sent := a.Sent()
	t.Logf("%s: %d/%d frames, proxy %+v", p.Describe(), got, sent, p.Stats())
	if got < sent*80/100 || got >= sent {
		t.Fatalf("%d/%d frames through one 10%% crossing", got, sent)
	}
	b.AwaitProbe(t, a.Session(), 1, wait)
}

// TestCutRestoreAndIdleTimeout: a short cut is survived, a long one ends the
// session through QUIC's idle timeout and the client reports it as such.
func TestCutRestoreAndIdleTimeout(t *testing.T) {
	s := fakeserver.Start(t, fakeserver.Config{IdleTimeout: 2 * time.Second})
	p := netimpair.Start(t, s.Addr, netimpair.Config{})
	o := opts(s, "cut", 1)
	o.IdleTimeout = 2 * time.Second
	a := neoclient.Join(t, "https://"+p.Addr+"/neo/v1", o)

	p.Cut()
	base := a.AudioCount(a.Session())
	for i := 0; i < 10; i++ {
		_ = a.SendProbe(wire.TargetLoopback)
		time.Sleep(20 * time.Millisecond)
	}
	a.ExpectNoNewAudioFrom(t, a.Session(), base, 300*time.Millisecond)
	p.Restore()
	if _, err := a.Ping(ctx(t)); err != nil {
		t.Fatalf("ping after restore: %v", err)
	}
	_ = a.SendProbe(wire.TargetLoopback)
	a.AwaitProbe(t, a.Session(), 1, wait)

	p.Cut()
	ce, err := a.AwaitClose(10 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !ce.IdleTimeout() {
		t.Fatalf("closed with %v, want an idle timeout", ce)
	}
}
