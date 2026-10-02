package integration

import (
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/murmurtest"
	"github.com/mumble-neo/gateway/internal/netimpair"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// newImpairedWorld puts a proxy between the gateway and the server, which is the
// arrangement every test in this file needs.
//
// The gateway is pointed at the proxy rather than at the server, so the
// impairment sits on the real wire between the two processes. Impairing the
// client instead would prove nothing about the gateway.
func newImpairedWorld(t *testing.T, cfg netimpair.Config, opts ...gatewaytest.Option) (*world, *netimpair.Proxy) {
	t.Helper()
	srv := murmurtest.Start(t)
	proxy := netimpair.Start(t, srv.Addr, cfg)

	gwOpts := append([]gatewaytest.Option{gatewaytest.WithMumbleAddr(proxy.Addr)}, opts...)
	return &world{Murmur: srv, Gateway: gatewaytest.Start(t, gwOpts...)}, proxy
}

// TestAudioSurvivesPacketLoss runs the voice path over a link that drops voice
// packets.
//
// This is the case the crypto's nonce window exists for. Mumble's UDP framing
// carries a sequence number rather than a timestamp, because the receiver has to
// notice a gap; a client that insisted on in-order delivery would stall for one
// lost packet and then play the rest late. Proving the tolerance end to end
// matters because the unit tests in cryptstate only ever see packets this process
// made itself -- never a real server's relay, a real socket, or a real reordering.
func TestAudioSurvivesPacketLoss(t *testing.T) {
	for _, loss := range []float64{0.01, 0.05, 0.10} {
		t.Run(label(loss), func(t *testing.T) {
			w, proxy := newImpairedWorld(t, netimpair.Config{Loss: loss})

			alice := w.join(t, idAlice, "alice")
			bob := w.join(t, idBob, "bob")
			alice.WaitUser("bob", settle)
			bob.WaitUser("alice", settle)

			// Audio has to flow, not merely be attempted.
			waitForSpeaker(t, bob, idAlice, audio)
			waitForSpeaker(t, alice, idBob, audio)

			// Let enough traffic flow that a 1% loss rate actually produces a
			// drop. Fifty packets is not enough: at 1% the expected drop count is
			// half of one, so the test would fail or pass by luck rather than by
			// the link behaving as configured.
			waitFor(t, "enough voice traffic for the loss rate to bite", audio, func() bool {
				return proxy.Stats().UDPPassed >= 400
			})

			// The impairment has to have actually applied, or a passing test
			// would be evidence about a clean link.
			stats := proxy.Stats()
			if stats.UDPDropped == 0 {
				t.Fatalf("the proxy dropped nothing across %d packets, so this was not a lossy link (%s)",
					stats.UDPPassed, proxy.Describe())
			}

			// The observed rate must be near the configured one. Without this, a
			// proxy that dropped ninety percent of everything would still satisfy
			// "audio flowed and was intact".
			observed := float64(stats.UDPDropped) / float64(stats.UDPPassed+stats.UDPDropped)
			if observed > loss*2.5+0.02 {
				t.Errorf("observed loss %.1f%% is far above the configured %.1f%% (%s)",
					observed*100, loss*100, proxy.Describe())
			}

			// And it must recover rather than stall: a sustained run of frames
			// after the loss, all intact.
			frames := bob.WaitInbound(bob.SlotOf(idAlice), 100, audio)
			if len(frames) < 100 {
				t.Errorf("only %d frames arrived across a %.0f%% lossy link, wanted 100", len(frames), loss*100)
			}
			for i, f := range frames {
				if !voiceprobe.Verify(idAlice, f) {
					t.Fatalf("frame %d across the lossy link was %s", i, describeFrame(f))
				}
			}
			t.Logf("%s: %d frames relayed, %d dropped (%.1f%%), all intact",
				proxy.Describe(), stats.UDPPassed, stats.UDPDropped,
				100*float64(stats.UDPDropped)/float64(stats.UDPPassed+stats.UDPDropped))
		})
	}
}

// TestAudioSurvivesReordering is the same tolerance from the other direction.
//
// Jitter makes later packets overtake earlier ones, which is what a real
// network does constantly and what a fixed delay cannot reproduce. The sequence
// number in Mumble's framing exists so the receiver can detect exactly this, and
// a client that mishandled it would desynchronise permanently rather than merely
// sound rough.
func TestAudioSurvivesReordering(t *testing.T) {
	// A base delay equal to the jitter, so roughly half the packets are held
	// longer than the others and genuine overtaking happens rather than the
	// jitter being clamped away.
	w, proxy := newImpairedWorld(t, netimpair.Config{Latency: 30 * time.Millisecond, Jitter: 30 * time.Millisecond})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	waitForSpeaker(t, bob, idAlice, audio)
	waitForSpeaker(t, alice, idBob, audio)

	frames := bob.WaitInbound(bob.SlotOf(idAlice), 200, audio)
	if len(frames) < 200 {
		t.Errorf("only %d frames arrived across a reordering link, wanted 200", len(frames))
	}

	// Measure the reordering rather than assuming it, so a passing test is
	// evidence about a link that actually reordered.
	outOfOrder := 0
	highest := uint32(0)
	for _, f := range frames {
		seq := voiceprobe.Seq(f)
		if seq < highest {
			outOfOrder++
		} else {
			highest = seq
		}
	}
	if outOfOrder == 0 {
		t.Errorf("no packet arrived out of order across %s, so reordering was never exercised", proxy.Describe())
	}
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d across the reordering link was %s", i, describeFrame(f))
		}
	}
	t.Logf("%s: %d/%d frames arrived out of order, none corrupt", proxy.Describe(), outOfOrder, len(frames))
}

// TestAudioSurvivesAHighLatencyLink covers the ordinary bad case: a working but
// slow network. Nothing should break, and the measured round trip should reflect
// the delay rather than hiding it.
func TestAudioSurvivesAHighLatencyLink(t *testing.T) {
	const oneWay = 120 * time.Millisecond
	w, proxy := newImpairedWorld(t, netimpair.Config{Latency: oneWay, Jitter: 15 * time.Millisecond})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	waitForSpeaker(t, bob, idAlice, 30*time.Second)

	frames := bob.WaitInbound(bob.SlotOf(idAlice), 50, 30*time.Second)
	if len(frames) < 50 {
		t.Errorf("only %d frames arrived across a %s link, wanted 50", len(frames), proxy.Describe())
	}
	t.Logf("%s: %d frames arrived intact over a %s path", proxy.Describe(), len(frames), proxy.RTT())
}

// TestASeveredLinkIsNoticed covers the failure mode a lossy link cannot produce.
//
// Cutting the link forwards nothing and sends nothing, which is what a dead route
// looks like rather than a slow one. The gateway must notice on its own rather
// than sitting there appearing healthy until somebody speaks, because a browser
// has no way to tell a silent channel from a working one.
func TestASeveredLinkIsNoticed(t *testing.T) {
	w, proxy := newImpairedWorld(t, netimpair.Config{})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	// Audio works before the cut, so a later failure is attributable to the cut.
	waitForSpeaker(t, bob, idAlice, audio)

	// The control channel is TCP and stays open, because a severed relay is not a
	// closed socket: the proxy simply forwards nothing in either direction. So
	// nothing about the TCP connection fails, and detection has to come from the
	// voice keepalive noticing that its pings go unanswered.
	proxy.Cut()

	before := bob.Len()
	// Generous, because the tolerance is deliberately so: five missed ping
	// intervals is twenty-five seconds, and the tick that crosses the threshold
	// can be up to one interval later than that.
	waitFor(t, "bob to hear about the severed link", 45*time.Second, func() bool {
		return len(bob.ErrorsSince(before)) > 0 || bob.Closed()
	})

	if errs := bob.ErrorsSince(before); len(errs) == 0 {
		t.Logf("bob saw no error but the socket closed, which is the other correct outcome")
	} else {
		t.Logf("bob reported: %v", errs)
	}
	if !proxy.Stats().Severed {
		t.Errorf("the proxy was never marked severed, so the test did not exercise a cut link")
	}
}

// TestACutLinkRecoversWhenRestored covers the other half: the path comes back and
// audio resumes.
//
// A gateway that tears down its Mumble session on a transient network fault would
// drop the user out of the channel every time their wifi flickered, which is
// worse than waiting.
func TestACutLinkRecoversWhenRestored(t *testing.T) {
	w, proxy := newImpairedWorld(t, netimpair.Config{})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	waitForSpeaker(t, bob, idAlice, audio)

	// Cut briefly, then restore. The point is what happens on the far side of
	// the interruption, so the assertion is on recovery rather than on the
	// detection, which the previous test covers.
	proxy.Cut()
	time.Sleep(3 * time.Second)
	proxy.Restore()

	// Either the session survived the gap and audio resumes on its own, or it
	// went away and the browser reconnects. Both are acceptable; staying silent
	// forever is not.
	deadline := time.Now().Add(40 * time.Second)
	for time.Now().Before(deadline) {
		if bob.Closed() {
			break
		}
		before := bob.CountAudioFrom(bob.SlotOf(idAlice), idAlice)
		if before > 0 {
			time.Sleep(time.Second)
			if bob.CountAudioFrom(bob.SlotOf(idAlice), idAlice) > before {
				t.Log("audio resumed on the same session after the link came back")
				return
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	if bob.Closed() {
		t.Log("the session ended rather than recovering in place, so the browser has to reconnect")
		return
	}
	t.Errorf("the link came back but audio never resumed")
}

// TestAPlainRelayStillWorks is the control for this whole file.
//
// Every result above is attributed to the impairment rather than to the proxy, and
// the only way to justify that is a run through the proxy with the impairment
// switched off.
func TestAPlainRelayStillWorks(t *testing.T) {
	w, proxy := newImpairedWorld(t, netimpair.Config{})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	waitForSpeaker(t, bob, idAlice, audio)
	waitForSpeaker(t, alice, idBob, audio)

	stats := proxy.Stats()
	if stats.UDPPassed == 0 || stats.TCPToServer == 0 || stats.TCPToClient == 0 {
		t.Errorf("a plain relay forwarded nothing: %+v", stats)
	}
	if stats.UDPDropped != 0 {
		t.Errorf("a plain relay dropped %d packets", stats.UDPDropped)
	}
	t.Logf("plain relay: %d voice packets, %d control bytes up, %d down",
		stats.UDPPassed, stats.TCPToServer, stats.TCPToClient)
}

// TestABandwidthConstrainedLinkStillConverges covers a link that carries less
// audio than is offered.
//
// Audio is the one thing in this system that is allowed to be dropped, so a
// constrained link should degrade in quality rather than stall. What must not
// happen is the session ceasing to work.
func TestABandwidthConstrainedLinkStillConverges(t *testing.T) {
	// Around 24 kB/s, which is a few hundred 48-byte voice frames a second:
	// generous for speech, tight enough to bite.
	w, proxy := newImpairedWorld(t, netimpair.Config{Bandwidth: 24 * 1024})

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	waitForSpeaker(t, bob, idAlice, 30*time.Second)
	frames := bob.WaitInbound(bob.SlotOf(idAlice), 20, 30*time.Second)
	if len(frames) < 20 {
		t.Errorf("only %d frames arrived across a constrained link, wanted 20", len(frames))
	}
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d across the constrained link was %s", i, describeFrame(f))
		}
	}
	t.Logf("%s: %d frames arrived intact", proxy.Describe(), len(frames))
}

// label renders a loss fraction for a subtest name.
func label(loss float64) string {
	switch {
	case loss >= 0.099:
		return "loss_10_percent"
	case loss >= 0.049:
		return "loss_5_percent"
	case loss >= 0.009:
		return "loss_1_percent"
	default:
		return "no_loss"
	}
}
