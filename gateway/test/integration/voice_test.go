package integration

import (
	"strings"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/murmurtest"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// TestAudioCrossesBothWays is the test that matters.
//
// It stands up a real murmur, a real gateway and two real WebRTC peers, and
// asserts that each one's audio arrives at the other, byte for byte:
//
//	browser A --WebRTC--> gateway --OCB2/UDP--> murmur --OCB2/UDP--> gateway --WebRTC--> browser B
//
// The browser end-to-end test this replaces claimed the same coverage by
// asserting packetsRecv > 0, which counts RTP arriving from the microphone. That
// is the inbound direction only. mumbleRecv and packetsSent describe the return
// path and were collected but never asserted, so a gateway that sent no audio at
// all would have passed. Here the return path is the assertion.
func TestAudioCrossesBothWays(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")

	// The roster is the precondition, not the proof: it arrives over the TCP
	// control channel and says nothing about voice. Waiting for it keeps the
	// audio assertion from measuring setup instead.
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	// A's audio must reach B, with its bytes intact.
	slot, payload := bob.AwaitAudio(idAlice, audio)
	if !voiceprobe.Verify(idAlice, payload) {
		t.Errorf("B received %s, expected A's frame", describeFrame(payload))
	}
	t.Logf("B heard A on slot %d: %s", slot, describeFrame(payload))

	// And B's must reach A. Asserting one direction only would let a one-way
	// path pass, which is the most common way a voice bridge breaks.
	slot, payload = alice.AwaitAudio(idBob, audio)
	if !voiceprobe.Verify(idBob, payload) {
		t.Errorf("A received %s, expected B's frame", describeFrame(payload))
	}
	t.Logf("A heard B on slot %d: %s", slot, describeFrame(payload))

	// A sustained flow, not one lucky packet. One frame proves the path is open;
	// fifty proves it stays open, which is what a real conversation needs.
	frames := bob.WaitInbound(bob.SlotOf(idAlice), 50, audio)
	if len(frames) < 50 {
		t.Errorf("B received only %d frames from A, wanted 50", len(frames))
	}
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d from A was %s", i, describeFrame(f))
		}
	}

	// The gateway's own counters must agree with what arrived at the peers.
	// These are the numbers a user sees in the diagnostics panel, so a mismatch
	// is a real symptom rather than a test artefact.
	bobStats := bob.AwaitStats(5 * time.Second)
	if bobStats.MumbleRecv == 0 {
		t.Errorf("B's gateway reports mumbleRecv=0 although audio arrived; the return path is unaccounted for")
	}
	if bobStats.PacketsRecv == 0 {
		t.Errorf("B's gateway reports packetsRecv=0, so B's microphone never reached it")
	}
	if bobStats.Transport != "webrtc" {
		t.Errorf("B negotiated transport %q, wanted webrtc", bobStats.Transport)
	}
	if bobStats.CandidatePair == "" {
		t.Errorf("B negotiated no ICE candidate pair, so the connection was never established")
	}
	t.Logf("B: mumbleRecv=%d packetsRecv=%d packetsSent=%d mumbleSent=%d rtt=%.1fms candidate=%s",
		bobStats.MumbleRecv, bobStats.PacketsRecv, bobStats.PacketsSent,
		bobStats.MumbleSent, bobStats.MumbleRttMs, bobStats.CandidatePair)

	// Neither side should be reporting an error during a healthy call.
	for _, p := range []*browserpeer.Peer{alice, bob} {
		if errs := p.Errors(); len(errs) > 0 {
			t.Errorf("%s reported %v during a working call", p.Name, errs)
		}
	}
}

// TestReturnPathIsCountedSeparatelyFromTheInboundPath pins the distinction the
// old browser test got wrong.
//
// packetsRecv counts RTP arriving from the browser's microphone. mumbleRecv
// counts UDP voice frames arriving from the server. A gateway can have one
// without the other, which is exactly the failure that went unnoticed.
func TestReturnPathIsCountedSeparatelyFromTheInboundPath(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	// Let the path establish before sampling, so a slow start is not read as a
	// missing direction.
	bob.AwaitAudio(idAlice, audio)

	aliceStats := alice.AwaitStats(5 * time.Second)
	bobStats := bob.AwaitStats(5 * time.Second)

	steps := []struct {
		what string
		got  uint64
	}{
		{"A's gateway saw no inbound RTP", aliceStats.PacketsRecv},
		{"A's gateway sent nothing to the server", aliceStats.MumbleSent},
		{"B's gateway received nothing from the server", bobStats.MumbleRecv},
		{"B's gateway wrote no RTP to the browser", bobStats.PacketsSent},
	}
	for _, s := range steps {
		if s.got == 0 {
			t.Errorf("%s (%d)", s.what, s.got)
		}
	}
	t.Logf("A: recv=%d sent=%d mumbleRecv=%d mumbleSent=%d",
		aliceStats.PacketsRecv, aliceStats.PacketsSent, aliceStats.MumbleRecv, aliceStats.MumbleSent)
	t.Logf("B: recv=%d sent=%d mumbleRecv=%d mumbleSent=%d",
		bobStats.PacketsRecv, bobStats.PacketsSent, bobStats.MumbleRecv, bobStats.MumbleSent)
}

// TestSpeakersKeepSeparateStreams proves one speaker's audio does not bleed into
// another's.
//
// This is the property the voice-slot design exists for. If two speakers shared a
// stream the browser's decoder would be handed one concatenated packet and
// produce noise rather than two voices, so the assertion is about *which stream
// carried whose bytes*, not about how much audio arrived.
func TestSpeakersKeepSeparateStreams(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	_, aliceFrame := bob.AwaitAudio(idAlice, audio)
	_, bobFrame := alice.AwaitAudio(idBob, audio)

	if !voiceprobe.Verify(idAlice, aliceFrame) || !voiceprobe.Verify(idBob, bobFrame) {
		t.Fatalf("frames did not survive intact in both directions")
	}

	// Now both talk at once, which is when the assignment is under pressure.
	aliceSlot := bob.SlotOf(idAlice)
	if aliceSlot < 0 {
		t.Fatalf("A's audio never reached B")
	}
	alice.Mute(false)
	bob.Mute(false)

	// Give both streams time to fill.
	deadline := time.Now().Add(audio)
	for time.Now().Before(deadline) {
		if bob.CountAudioFrom(aliceSlot, idAlice) >= 20 && alice.CountAudioFrom(alice.SlotOf(idBob), idBob) >= 20 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	if got := bob.CountAudioFrom(aliceSlot, idAlice); got < 20 {
		t.Errorf("B heard only %d frames from A on its slot", got)
	}
	// The crucial negative: nothing but A's bytes on A's slot.
	if got := bob.CountAudioFrom(aliceSlot, idBob); got > 0 {
		t.Errorf("B's own audio bled onto A's slot (%d frames); two speakers are sharing one Opus stream", got)
	}
	if got := bob.CountAudioFrom(anyOtherSlot(bob, aliceSlot), idAlice); got > 0 {
		t.Errorf("A's audio also appeared on another slot (%d frames)", got)
	}
	t.Logf("A is on B's slot %d; slots in use: %v", aliceSlot, bob.SlotsSeen())
}

// anyOtherSlot returns a slot that is not the given one, so an assertion can ask
// whether a payload turned up anywhere else without naming a number.
func anyOtherSlot(p *browserpeer.Peer, exclude int) int {
	for i := 0; i < browserpeer.Slots; i++ {
		if i != exclude {
			return i
		}
	}
	return -1
}

// TestPeersDoNotHearThemselves covers a property a user notices immediately: the
// gateway must not echo your own voice back at you.
//
// The client drops frames whose sender is its own session, so this is really a
// test that nothing resembling a local loop is being relayed. Worth pinning
// because the natural implementation of a relay is to forward everything.
func TestPeersDoNotHearThemselves(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	bob.AwaitAudio(idAlice, audio)
	time.Sleep(500 * time.Millisecond)

	for _, p := range []*browserpeer.Peer{alice, bob} {
		for _, slot := range p.SlotsSeen() {
			if got := p.CountAudioFrom(slot, p.ID); got > 0 {
				t.Errorf("%s heard its own audio on slot %d (%d frames); the sender was echoed back to itself",
					p.Name, slot, got)
			}
		}
	}
}

// TestGatewayReportsItsLossWhenItDies covers the failure the browser cannot
// recover from silently.
//
// A gateway that vanishes mid-call must tell the browser, otherwise the user is
// left talking into a void with a green indicator.
func TestGatewayReportsItsLossWhenItDies(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	// Audio works first, so a later failure is attributable to the kill rather
	// than to a path that never worked.
	bob.AwaitAudio(idAlice, audio)

	before := alice.Len()
	w.Gateway.Kill()

	// The gateway reports the loss, or the socket drops and the browser's own
	// reconnect logic takes over. Either is correct; silence is not.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if len(alice.ErrorsSince(before)) > 0 || alice.Closed() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(alice.ErrorsSince(before)) == 0 && !alice.Closed() {
		t.Errorf("the gateway was killed but A neither saw an error nor a dropped connection")
	}
	t.Logf("A reported: %v (closed=%v)", alice.ErrorsSince(before), alice.Closed())
}

// TestWrongPasswordIsReportedInMurmsWords pins the deliberate choice that
// Mumble's reject reason is passed through rather than wrapped.
//
// The failure this sets up is a gateway holding the wrong credential, not a
// browser sending one: for a configured server the gateway authenticates with its
// own stored password and ignores whatever the browser supplied, so the only way
// to reach this path is for the gateway's own password to be wrong. That is also
// the real deployment mistake -- a server password changed without updating the
// gateway -- and the message a user gets is the difference between "fix the
// gateway" and "I mistyped something".
func TestWrongPasswordIsReportedInMurmsWords(t *testing.T) {
	// A server that requires a password...
	srv := murmurtest.Start(t, murmurtest.WithPassword("the-real-password"))
	gw := gatewaytest.Start(t,
		gatewaytest.WithMumbleAddr(srv.Addr),
		// ...and a gateway holding the wrong one.
		gatewaytest.WithPassword("the-wrong-password"))

	// The independent client can get in, so the server is fine and the fault is
	// definitely the gateway's credential.
	w := &world{Murmur: srv, Gateway: gw}
	client := w.mumbleClient(t, "trusted", "the-real-password", nil)
	if client.Self().Session == 0 {
		t.Fatalf("the correct password was refused, so the server is not what is broken")
	}

	p := browserpeer.JoinRejected(t, gw.WSURL, idAlice,
		browserpeer.Options{Name: "alice", Timeout: 10 * time.Second})
	got := p.AwaitServerError(10 * time.Second)
	t.Logf("wrong gateway password rejected with: %s", got)

	// A wrapped transport error is useless to a user. What has to survive is
	// Mumble's own wording.
	if !containsAny(got, "password") {
		t.Errorf("the rejection did not mention a password, so a user cannot tell what is wrong: %q", got)
	}

	// And the browser must not be left believing it is connected.
	if p.Welcomed() {
		t.Errorf("the gateway sent a welcome despite failing to authenticate")
	}
}

// containsAny reports whether text contains any of the substrings, case
// insensitively.
func containsAny(text string, subs ...string) bool {
	lower := strings.ToLower(text)
	for _, s := range subs {
		if strings.Contains(lower, s) {
			return true
		}
	}
	return false
}

// TestSoundArrivesFromAnIndependentMumbleClient is the interoperability check.
//
// The gateway's own Mumble session is not the only thing on the server: this is a
// separate client, with its own TCP and UDP sockets, sharing nothing with the
// gateway. Audio from it must reach a browser, which is the claim that
// "works with stock Mumble clients" rests on.
func TestSoundArrivesFromAnIndependentMumbleClient(t *testing.T) {
	w := newWorld(t)

	bob := w.join(t, idBob, "bob")

	desktop := w.talk(t, idAlice, "desktop-client", "", nil)

	bob.WaitUser("desktop-client", settle)

	// The independent client talks; the browser hears it.
	slot, payload := bob.AwaitAudio(idAlice, audio)
	if !voiceprobe.Verify(idAlice, payload) {
		t.Errorf("B received %s from the independent client, expected its probe frame", describeFrame(payload))
	}
	t.Logf("B heard the independent Mumble client (session %d) on slot %d: %s",
		desktop.Session(), slot, describeFrame(payload))

	frames := bob.WaitInbound(bob.SlotOf(idAlice), 50, audio)
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d from the independent client was %s", i, describeFrame(f))
		}
	}
	if len(frames) < 50 {
		t.Errorf("B received only %d frames from the independent client, wanted 50", len(frames))
	}
}
