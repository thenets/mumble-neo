package integration

import (
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// These tests put netimpair (a UDP+TCP relay that drops, delays and
// reorders QUIC packets) between one client and the real server. Voice rides
// unreliable QUIC datagrams, control rides a QUIC stream: loss must cost
// voice frames only, never control messages.

// TestLossyLink: through 10% packet loss each way, every control message
// arrives, and at least 85% of voice frames do.
func TestLossyLink(t *testing.T) {
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) {
		c.MessageLimit, c.MessageBurst = 1000, 1000 // the default 1/s would throttle the test
	}})
	p := w.Impair(t, netimpair.Config{Loss: 0.10, Latency: 10 * time.Millisecond, Jitter: 5 * time.Millisecond})
	a := w.ClientVia(t, p.Addr, "lossy", neoclient.Options{ProbeID: 1})
	b := w.probe(t, "direct", 2)
	if _, err := a.WaitUser("direct", wait); err != nil {
		t.Fatal(err)
	}

	// Control, both ways across the lossy link.
	const msgs = 30
	for i := 0; i < msgs; i++ {
		if err := a.Chat(ctx(t), "up "+strconv.Itoa(i)); err != nil {
			t.Fatalf("chat %d: %v", i, err)
		}
		if err := b.Chat(ctx(t), "down "+strconv.Itoa(i)); err != nil {
			t.Fatalf("chat %d: %v", i, err)
		}
	}
	countPrefix := func(c *neoclient.Client, prefix string) int {
		return neoclient.Count(c, func(m *pb.TextMessage) bool { return strings.HasPrefix(m.Message, prefix) })
	}
	deadline := time.Now().Add(wait)
	for countPrefix(b, "up ") < msgs || countPrefix(a, "down ") < msgs {
		if time.Now().After(deadline) {
			t.Fatalf("control messages lost: bob got %d/%d, lossy got %d/%d",
				countPrefix(b, "up "), msgs, countPrefix(a, "down "), msgs)
		}
		time.Sleep(20 * time.Millisecond)
	}
	// In order, too (one QUIC stream).
	ups := neoclient.All(b, func(m *pb.TextMessage) bool { return strings.HasPrefix(m.Message, "up ") })
	for i, m := range ups {
		if m.Message != "up "+strconv.Itoa(i) {
			t.Fatalf("control message %d is %q", i, m.Message)
		}
	}

	// Voice: 6 s at 50 frames/s, uplink across the lossy link. One crossing
	// at 10% loss delivers ~90%; 85% leaves 2.5 standard deviations.
	a.StartAudio(wire.TargetNormal)
	time.Sleep(6 * time.Second)
	a.StopAudio()
	got := b.SettledFrom(a.Session(), wait)
	sent := a.Sent()
	st := p.Stats()
	t.Logf("%s: bob heard %d/%d frames; proxy %+v", p.Describe(), got, sent, st)
	if st.UDPDropped == 0 {
		t.Fatal("the proxy dropped nothing: the impairment did not apply")
	}
	if got*100 < sent*85 {
		t.Fatalf("only %d/%d voice frames (%.1f%%) through 10%% loss, want >= 85%%", got, sent, 100*float64(got)/float64(sent))
	}
	if got > sent {
		t.Fatalf("%d frames heard, more than the %d sent", got, sent)
	}
	b.AwaitProbe(t, a.Session(), 1, wait)
	if s := b.VoiceStats(); s.Malformed != 0 {
		t.Fatalf("%d malformed voice bodies", s.Malformed)
	}
}

// TestReorderRecoverableBySeq: jitter delivers datagrams out of order; the
// wire seq (10 ms units, +2 per 20 ms frame, RFC 1982 order) is enough for a
// receiver to put them back: sorting by seq restores the sender's order with
// no duplicates and no gaps larger than the losses.
func TestReorderRecoverableBySeq(t *testing.T) {
	w := newWorld(t)
	// 40 ms of jitter on 20 ms frames: neighbours overtake each other often.
	p := w.Impair(t, netimpair.Config{Latency: 30 * time.Millisecond, Jitter: 40 * time.Millisecond})
	a := w.ClientVia(t, p.Addr, "jittery", neoclient.Options{ProbeID: 1})
	b := w.probe(t, "direct", 2)
	if _, err := a.WaitUser("direct", wait); err != nil {
		t.Fatal(err)
	}

	// Start near the wrap, so ordering has to use serial arithmetic.
	const frames = 150
	seq := uint16(65536 - 100)
	tick := time.NewTicker(20 * time.Millisecond)
	for i := 0; i < frames; i++ {
		if err := a.SendVoice(wire.TargetNormal, seq, voiceprobe.Frame(1, uint32(i)), neoclient.VoiceFlags{}); err != nil {
			t.Fatal(err)
		}
		seq += 2
		<-tick.C
	}
	tick.Stop()
	b.SettledFrom(a.Session(), wait)

	fs := b.Frames(a.Session())
	if len(fs) < frames*95/100 {
		t.Fatalf("only %d/%d frames without configured loss", len(fs), frames)
	}
	reordered := 0
	for i := 1; i < len(fs); i++ {
		if wire.SeqLess(fs[i].Seq, fs[i-1].Seq) {
			reordered++
		}
	}
	t.Logf("%s: %d frames, %d arrived after a later one; proxy %+v", p.Describe(), len(fs), reordered, p.Stats())
	if reordered == 0 {
		t.Fatal("nothing arrived out of order: the test proves nothing")
	}

	sort.SliceStable(fs, func(i, j int) bool { return wire.SeqLess(fs[i].Seq, fs[j].Seq) })
	for i, f := range fs {
		if !voiceprobe.Verify(1, f.Body) {
			t.Fatalf("frame %d corrupted: %s", i, voiceprobe.Describe(f.Body))
		}
		if i == 0 {
			continue
		}
		prev := fs[i-1]
		if f.Seq == prev.Seq {
			t.Fatalf("duplicate seq %d", f.Seq)
		}
		// The payload counter is the sender's true order: after sorting by
		// wire seq it must be strictly increasing, and seq must advance by
		// exactly 2 per frame between them.
		pn, n := voiceprobe.Seq(prev.Body), voiceprobe.Seq(f.Body)
		if n <= pn || uint16(f.Seq-prev.Seq) != uint16(2*(n-pn)) {
			t.Fatalf("after sorting by seq: frame #%d (seq %d) follows #%d (seq %d)", n, f.Seq, pn, prev.Seq)
		}
	}
}

// TestCutTimesOut: a client whose network vanishes is removed by the
// server's QUIC idle timeout; the others see UserRemoved with
// REMOVE_REASON_TIMEOUT within that timeout (plus scheduling slack).
func TestCutTimesOut(t *testing.T) {
	const idle = 2 * time.Second
	w := newWorld(t, neotest.Options{IdleTimeout: idle})
	p := w.Impair(t, netimpair.Config{})
	a := w.ClientVia(t, p.Addr, "doomed", neoclient.Options{ProbeID: 1, AllowViolations: true})
	b := w.Client(t, "watcher")
	as := a.Session()
	if _, err := b.WaitUser("doomed", wait); err != nil {
		t.Fatal(err)
	}

	mark := b.Mark()
	cut := time.Now()
	p.Cut()
	rm := neoclient.AwaitSince(t, b, mark, idle+3*time.Second, func(m *pb.UserRemoved) bool { return m.Session == as })
	took := time.Since(cut)
	t.Logf("removed after %s: %v", took.Round(10*time.Millisecond), rm)
	if rm.Reason != pb.RemoveReason_REMOVE_REASON_TIMEOUT {
		t.Fatalf("removed with %v, want TIMEOUT", rm.Reason)
	}
	if took < idle/2 {
		t.Fatalf("removed after %s, before the %s idle timeout could fire", took, idle)
	}
	if err := b.WaitGone("doomed", wait); err != nil {
		t.Fatal(err)
	}
}

// TestCutRestoreKeepsSession: a cut shorter than the idle timeout is
// survived: the session, its state and its voice continue, and nobody sees
// it leave.
func TestCutRestoreKeepsSession(t *testing.T) {
	const idle = 3 * time.Second
	w := newWorld(t, neotest.Options{IdleTimeout: idle})
	p := w.Impair(t, netimpair.Config{})
	a := w.ClientVia(t, p.Addr, "flaky", neoclient.Options{ProbeID: 1})
	b := w.probe(t, "watcher", 2)
	as := a.Session()
	if _, err := b.WaitUser("flaky", wait); err != nil {
		t.Fatal(err)
	}

	mark := b.Mark()
	p.Cut()
	// Voice sent into the cut is lost, not queued.
	base := b.AudioCount(as)
	talk(t, a, wire.TargetNormal, 10)
	time.Sleep(idle / 3)
	p.Restore()

	if _, err := a.DatagramPing(ctx(t)); err != nil {
		t.Fatalf("datagram ping after restore: %v", err)
	}
	if err := a.Chat(ctx(t), "still here"); err != nil {
		t.Fatal(err)
	}
	b.AwaitChat(t, "still here", wait)
	if a.Session() != as {
		t.Fatal("session changed")
	}
	if got := b.AudioCount(as); got != base {
		t.Fatalf("%d frames sent during the cut arrived late", got-base)
	}
	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextNormal)

	// Well past the idle timeout: nobody saw the session go.
	time.Sleep(idle)
	neoclient.ExpectNoneSince(t, b, mark, quiet, func(m *pb.UserRemoved) bool { return m.Session == as })
	select {
	case <-a.Closed():
		t.Fatalf("session closed: %v", a.CloseErr())
	default:
	}
}
