package integration

import (
	"testing"

	"github.com/mumble-neo/gateway/internal/netimpair"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// tcpOnlyWorld puts a UDP-blackholing proxy between the gateway and the server.
//
// Loss 1.0 is not "a bad link", it is the deployment this exists for: a cloud
// firewall or NAT that opened 64738/tcp and never 64738/udp, or a container
// network that never got a route for it. From inside the gateway that is
// indistinguishable from a server that does not speak voice at all, while the
// control channel -- which carries the roster, the text messages and the mute
// state -- keeps working perfectly. So a gateway that reads "no UDP" as "no
// voice" produces a session that looks completely healthy to everyone except the
// person talking.
func tcpOnlyWorld(t *testing.T) (*world, *netimpair.Proxy) {
	t.Helper()
	return newImpairedWorld(t, netimpair.Config{Loss: 1})
}

// TestVoiceCrossesTheControlChannelWhenUDPIsBlocked is the regression test for
// "nobody could hear me".
//
// Everything else in this suite runs over loopback, where UDP always works, so
// the gateway's assumption that voice implies UDP was never load-bearing. Here
// UDP from the gateway to the server is dropped in both directions and the claim
// is that audio still crosses between two real browser peers, byte for byte,
// because Mumble still accepts voice tunnelled through the control channel:
// Server::message dispatches TCPMSG_UDPTUNNEL ahead of the protobuf handler (so
// the empty msgUDPTunnel handler that the type table is named after is never the
// code that runs), and the tunnelled payload is the same plaintext frame a UDP
// datagram carries before encryption.
func TestVoiceCrossesTheControlChannelWhenUDPIsBlocked(t *testing.T) {
	w, proxy := tcpOnlyWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")

	// The roster still arrives, over TCP. That is the trap: a working roster is
	// exactly what a silently muted gateway looks like.
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	slot, payload := bob.AwaitAudio(idAlice, audio)
	if !voiceprobe.Verify(idAlice, payload) {
		t.Errorf("B received %s, expected A's frame", describeFrame(payload))
	}
	t.Logf("B heard A on slot %d with udp dropped: %s", slot, describeFrame(payload))

	slot, payload = alice.AwaitAudio(idBob, audio)
	if !voiceprobe.Verify(idBob, payload) {
		t.Errorf("A received %s, expected B's frame", describeFrame(payload))
	}
	t.Logf("A heard B on slot %d with udp dropped: %s", slot, describeFrame(payload))

	// One packet proves a path is open; fifty prove it stays open, which is the
	// shape of the report from the field, where the failure is that nobody hears
	// you *during a conversation* rather than that the first frame never arrived.
	frames := bob.WaitInbound(bob.SlotOf(idAlice), 50, audio)
	if len(frames) < 50 {
		t.Errorf("B received only %d frames from A with udp dropped, wanted 50", len(frames))
	}
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d from A was %s", i, describeFrame(f))
		}
	}

	// The impairment has to have actually applied, or a passing test would be
	// evidence about a link that worked.
	stats := proxy.Stats()
	if stats.UDPPassed != 0 {
		t.Errorf("the proxy forwarded %d udp packets; udp was supposed to be blackholed (%s)",
			stats.UDPPassed, proxy.Describe())
	}
	if stats.UDPDropped == 0 {
		t.Fatalf("the proxy dropped nothing at all, so this was not a udp-hostile link (%s)",
			proxy.Describe())
	}
	t.Logf("%s: %d udp packets dropped, %d control bytes up and %d down; %d frames arrived intact",
		proxy.Describe(), stats.UDPDropped, stats.TCPToServer, stats.TCPToClient, len(frames))

	// The gateway should not be apologising to the browser either: with voice
	// carried over the control channel this is a working session.
	if errs := bob.Errors(); len(errs) > 0 {
		t.Errorf("B reported %v although voice was reaching it", errs)
	}
}

// TestVoiceTunnelInteroperatesWithAUDPClient covers the direction only a real
// server can produce.
//
// The two participants are deliberately asymmetric. The independent client is a
// genuine Mumble client over genuine UDP; the gateway has no UDP at all. So
// murmur has to relay between an encrypted datagram and a plaintext tunnel frame
// in the same breath, and has to work out for itself which of the two to use for
// each participant. That is the part a stub server cannot show.
func TestVoiceTunnelInteroperatesWithAUDPClient(t *testing.T) {
	w, proxy := tcpOnlyWorld(t)

	bob := w.join(t, idBob, "bob")
	desktop := w.talk(t, idAlice, "desktop-client", "", nil)

	bob.WaitUser("desktop-client", settle)

	// The desktop client's UDP voice reaches the browser through the tunnel.
	slot, payload := bob.AwaitAudio(idAlice, audio)
	if !voiceprobe.Verify(idAlice, payload) {
		t.Errorf("B received %s from the udp client, expected its probe frame", describeFrame(payload))
	}
	t.Logf("B heard the udp client (session %d) on slot %d with the gateway's udp dropped: %s",
		desktop.Session(), slot, describeFrame(payload))

	// And the browser's tunnelled frames have to come back out as UDP for it.
	// The recorder is keyed by sender, so this is the gateway's Mumble session
	// for bob, not the desktop client's own.
	frames := desktop.WaitForN(t, bob.Session(), 20, audio)
	if len(frames) < 20 {
		t.Errorf("the independent client received only %d frames from the tunneled gateway, wanted 20", len(frames))
	}
	for i, f := range frames {
		if !voiceprobe.Verify(idBob, f) {
			t.Fatalf("frame %d at the independent client was %s", i, describeFrame(f))
		}
	}

	stats := proxy.Stats()
	t.Logf("%s: %d udp packets dropped, %d control bytes up and %d down",
		proxy.Describe(), stats.UDPDropped, stats.TCPToServer, stats.TCPToClient)
}
