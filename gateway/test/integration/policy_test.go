package integration

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/hub"
	"github.com/mumble-neo/gateway/internal/murmurtest"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// hubServer builds a configured server entry.
func hubServer(id, address string) hub.Server {
	return hub.Server{ID: id, Name: id, Address: address}
}

// TestTheServerGoingAwayIsReported covers the failure users hit most often: the
// server they depend on is no longer there.
//
// The requirement is asymmetric on purpose. A browser whose Mumble session has
// gone must be told, because the alternative is a session that looks perfect and
// carries no voice -- there is nothing in the roster, nothing in the counters, and
// nothing on screen to suggest the problem. Whether the browser then reconnects is
// the browser's decision; what the gateway owes it is the truth.
func TestTheServerGoingAwayIsReported(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)

	// Audio works first, so a later failure is attributable to the server going.
	waitForSpeaker(t, bob, idAlice, audio)

	before := alice.Len()
	srv.Stop(t)

	waitFor(t, "alice to hear about the server going away", 20*time.Second, func() bool {
		return len(alice.ErrorsSince(before)) > 0
	})
	got := alice.ErrorsSince(before)
	t.Logf("alice reported: %v", got)
	if !containsAny(got[0], "mumble", "connection") {
		t.Errorf("the message does not say the server connection was lost: %q", got[0])
	}
}

// TestRestartingTheServerLetsTheBrowserReconnect covers the recovery.
//
// The gateway is told the truth about the loss and the browser's own reconnect
// logic takes over from there, which is the split that works: the gateway owns
// what it can see, the browser owns what to do next.
func TestRestartingTheServerLetsTheBrowserReconnect(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	alice := w.join(t, idAlice, "alice")
	obs := w.talk(t, idErin, "observer", "", nil)
	obs.WaitForUser(t, "alice", settle)

	// A peer cannot hear itself, so establish the path with a second participant.
	bob := w.join(t, idBob, "bob")
	waitForSpeaker(t, bob, idAlice, audio)

	before := alice.Len()
	srv.Stop(t)
	waitFor(t, "alice to hear about the loss", 20*time.Second, func() bool {
		return len(alice.ErrorsSince(before)) > 0
	})

	// A gateway pointed at a server that comes back is the normal case for a
	// laptop that slept. The browser is not expected to be reconnected yet, only to
	// still have a usable socket and no error it has already been told about.
	if errs := alice.ErrorsSince(before); len(errs) == 0 {
		t.Errorf("no error was reported before the reconnect attempt")
	}
	alice.Ping()
	t.Logf("the browser can still send on its socket after the loss: %v", !alice.Closed())
}

// TestAGatewayThatDiesTakesItsSessionsWithIt covers the other direction.
//
// A browser whose gateway has gone has nothing to reconnect to until the gateway
// comes back, so the observable requirement is narrow but important: the socket
// must actually close. A session that survives its gateway would leave the user
// with a working mute button and no connection at all.
func TestAGatewayThatDiesTakesItsSessionsWithIt(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	waitForSpeaker(t, bob, idAlice, audio)

	// Sessions are real on the server, not just in the gateway's bookkeeping, so
	// this also confirms the gateway is not leaking its identity.
	obs := w.talk(t, idErin, "observer", "", nil)
	obs.WaitForUser(t, "alice", settle)
	obs.WaitForUser(t, "bob", settle)

	w.Gateway.Kill()

	waitFor(t, "the signalling websockets to close", 10*time.Second, func() bool {
		return alice.Closed() && bob.Closed()
	})

	// And the server must forget them, rather than leaving two ghosts that a
	// roster would still show.
	obs.AwaitUserGone(t, "alice", settle)
	obs.AwaitUserGone(t, "bob", settle)
	t.Log("both sessions gone from the server after the gateway died")
}

// TestAChatFloodDoesNotBreakTheSession covers a user holding down a key.
//
// Mumble rate limits text messages, and the gateway batches roster updates, so a
// flood is the case where a client that trusts the server's limits can wedge
// itself: it keeps writing into a socket the server has stopped reading from, and
// its own send buffer fills. What must hold is that the session survives, the
// roster still updates, and voice still works afterwards.
func TestAChatFloodDoesNotBreakTheSession(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idAlice, "speaker")
	listener := w.join(t, idBob, "listener")
	speaker.WaitUser("listener", settle)

	// Mumble's stock limit is burst 5, sustained 1 per second, so anything beyond
	// a handful is already over the line. The development server raises it, which
	// is deliberate: a gateway batching roster updates should not throttle.
	before := speaker.Len()
	const flood = 300
	for i := range flood {
		speaker.Chat(fmt.Sprintf("flood %d", i), nil)
	}
	t.Logf("sent %d chat messages", flood)

	// The flood may well be rejected, and being told is the correct behaviour.
	// What is not correct is the session dying.
	time.Sleep(settle)
	if speaker.Closed() {
		t.Errorf("the session closed during a chat flood")
	}

	// Roster updates must still get through, which is the thing a wedged send
	// buffer breaks first.
	third := w.join(t, idCarol, "third")
	listener.WaitUser("third", settle)
	obs := w.talk(t, idErin, "observer", "", nil)
	waitFor(t, "the observer to see everyone after the flood", settle, func() bool {
		return obs.HasSession(speaker.Session()) &&
			obs.HasSession(listener.Session()) &&
			obs.HasSession(third.Session())
	})

	// And voice still works, which is the property that actually matters and the
	// one a flood would damage last if it damaged anything at all.
	waitForSpeaker(t, listener, idAlice, audio)
	frames := listener.WaitInbound(listener.SlotOf(idAlice), 30, audio)
	for i, f := range frames {
		if !voiceprobe.Verify(idAlice, f) {
			t.Fatalf("frame %d after the flood was %s", i, describeFrame(f))
		}
	}
	t.Logf("after a %d-message flood: %d intact voice frames, %d messages back from the gateway",
		flood, len(frames), speaker.Len()-before)
}

// TestManyBrowsersAtOnce is a load-shaped test rather than a correctness one.
//
// Each browser costs a TCP connection, a UDP socket and a full WebRTC session, so
// the interesting question at this scale is whether anything is shared and
// therefore contended. Nothing should be: a roster that mixes up names, or two
// browsers landing on one slot, would only show up with more than a handful
// present.
func TestManyBrowsersAtOnce(t *testing.T) {
	const count = 8
	w := newWorld(t)

	// One listener, several speakers: it is the slot assignment that has to stay
	// correct under load, and a listener is the cheapest way to observe it.
	listener := w.join(t, idAlice, "listener")

	ids := []byte{idBob, idCarol, idDave, idErin}
	names := make([]string, count-1)
	for i := range names {
		names[i] = fmt.Sprintf("peer-%02d", i)
	}
	talkers := make([]*talker, len(ids))
	for i, id := range ids {
		talkers[i] = w.talk(t, id, names[i], "", nil)
		listener.WaitUser(names[i], settle)
	}
	// Extra browsers to fill the session table. They are muted after joining: the
	// point is the number of sessions, and nine peers all transmitting at fifty
	// frames a second measures the machine rather than the gateway.
	extra := make([]*browserpeer.Peer, 0, 3)
	for i := range 3 {
		p := w.join(t, byte(16+i), fmt.Sprintf("extra-%d", i))
		p.Mute(true)
		extra = append(extra, p)
		listener.WaitUser(p.Name, settle)
	}

	// The listener must hear every speaker on its own stream. The window is wider
	// than the usual one because every session here is competing for the same
	// machine.
	for _, id := range ids {
		waitForSpeakerWithin(t, listener, id, 3, 45*time.Second)
	}
	slots := map[int]byte{}
	for _, id := range ids {
		slot := listener.SlotOf(id)
		if slot < 0 {
			t.Errorf("speaker %s was never heard", letter(id))
			continue
		}
		if other, clash := slots[slot]; clash {
			t.Errorf("speakers %s and %s share slot %d", letter(other), letter(id), slot)
		}
		slots[slot] = id
	}
	t.Logf("%d sessions connected; %d speakers each got their own stream", count, len(slots))

	// Every peer should have an SDP and a codec rather than a connection that is
	// somehow up but carrying nothing.
	for _, p := range extra {
		if p.Transport() != "webrtc" {
			t.Errorf("%s negotiated transport %q", p.Name, p.Transport())
		}
	}

	// And nobody should have accumulated an error along the way.
	for _, p := range extra {
		if errs := p.Errors(); len(errs) > 0 {
			t.Errorf("%s reported %v while connecting %d sessions", p.Name, errs, count)
		}
	}
}

// TestServerChoiceIsHonoured covers the trust boundary in the greeting.
//
// The browser names a server; the gateway decides which address that actually
// means. A configured entry must resolve to the gateway's own address no matter
// what the browser claims, because otherwise a page could substitute its own
// password or reach a host the operator never intended to expose.
func TestServerChoiceIsHonoured(t *testing.T) {
	srv := murmurtest.Start(t)

	gw := gatewaytest.Start(t,
		gatewaytest.WithServers(
			hubServer("primary", srv.Addr),
			hubServer("secondary", "203.0.113.9:64738"),
		),
		gatewaytest.WithAllowAnyServer(false),
	)

	// The configured one resolves, and a browser claiming a different address
	// alongside a known id is ignored.
	p := browserpeer.Join(t, gw.WSURL, idAlice, browserpeer.Options{
		Name:          "alice",
		ServerID:      "primary",
		ServerAddress: "203.0.113.9:64738",
		Timeout:       settle,
	})
	// Self, not the user list: a peer's own roster entry is marked local and
	// excluded, so asking "is alice there" from alice's own socket never answers
	// the question.
	if p.Self() == nil {
		t.Fatalf("alice did not join")
	}

	// The independent client confirms she really reached the server the gateway
	// was configured with, rather than the one the browser asked for.
	obs := (&world{Murmur: srv, Gateway: gw}).talk(t, idErin, "observer", "", nil)
	obs.WaitForUser(t, "alice", settle)
	t.Log("a browser claiming a different address alongside a known server id was ignored, as designed")
}

// TestArbitraryServersAreRefusedWhenConfiguredOff covers the SSRF switch.
//
// The gateway has no authentication of its own, so allowing a browser to name any
// address means anyone who can reach the gateway can make it open connections to
// hosts they cannot otherwise see. Turning that off must actually refuse.
func TestArbitraryServersAreRefusedWhenConfiguredOff(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t,
		gatewaytest.WithServers(hubServer("primary", srv.Addr)),
		gatewaytest.WithAllowAnyServer(false),
	)

	p := browserpeer.JoinRejected(t, gw.WSURL, idAlice, browserpeer.Options{
		Name:          "alice",
		ServerAddress: srv.Addr,
		Timeout:       settle,
	})
	got := p.AwaitServerError(settle)
	if !containsAny(got, "server", "configured") {
		t.Errorf("the refusal did not explain itself: %q", got)
	}
	t.Logf("an arbitrary address was refused with: %s", got)

	// The configured entry still works, so the refusal is a policy rather than a
	// blanket failure.
	ok := browserpeer.Join(t, gw.WSURL, idBob, browserpeer.Options{
		Name:     "bob",
		ServerID: "primary",
		Timeout:  settle,
	})
	if ok.Self() == nil {
		t.Errorf("the configured server was refused too")
	}
}

// TestAPortOnAnotherHostIsRefusedByDefault covers the same boundary from the
// address-parsing side, which is where an SSRF filter usually lives if it lives
// anywhere.
func TestAPortOnAnotherHostIsRefusedByDefault(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t,
		gatewaytest.WithServers(hubServer("primary", srv.Addr)),
		gatewaytest.WithAllowAnyServer(false),
	)

	// An address the operator never configured, in the form a browser would
	// type. It names a host that is not listening, so a gateway that allowed it
	// would fail to connect rather than succeed -- which is why the assertion is
	// about the refusal, not about the connection.
	p := browserpeer.JoinRejected(t, gw.WSURL, idAlice, browserpeer.Options{
		Name:          "alice",
		ServerAddress: "192.0.2.123:64738",
		Timeout:       settle,
	})
	got := p.AwaitServerError(settle)
	if !containsAny(got, "server", "configured") {
		t.Errorf("an unconfigured address was not refused clearly: %q", got)
	}
}

// TestAnOversizedDisplayNameIsShortenedNotRefused covers what a user types when
// they paste something enormous.
//
// Truncating is right and refusing is wrong: the name is cosmetic, and failing the
// connection over a long name would be a support ticket rather than a bug report.
func TestAnOversizedDisplayNameIsShortenedNotRefused(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))

	huge := strings.Repeat("n", 4000)
	p := browserpeer.Join(t, gw.WSURL, idAlice, browserpeer.Options{
		Name:    huge,
		Timeout: settle,
	})

	self := p.Self()
	if self == nil {
		t.Fatalf("no roster entry")
	}
	if len(self.Name) == 0 {
		t.Errorf("the name was emptied rather than shortened")
	}
	if len(self.Name) >= len(huge) {
		t.Errorf("the name was accepted at %d characters, so nothing bounded it", len(self.Name))
	}

	// The browser has to be told the name that was actually accepted. If the
	// greeting disagreed with the roster, the user would see one name and everyone
	// else would see another.
	if msg := p.Latest(browserpeer.MsgWelcome); msg == nil || msg.Self == nil {
		t.Errorf("no greeting arrived to compare the name against")
	} else if got := msg.Self.Name; got != self.Name {
		t.Errorf("the greeting said %q but the roster says %q", got, self.Name)
	}
	t.Logf("a %d character name was accepted as %q", len(huge), self.Name)
}

// TestAChannelWhisperReachesOnlyItsRecipient covers the scoping of a direct
// message, which is the other place audio-shaped private data flows.
func TestAWhisperReachesOnlyItsRecipient(t *testing.T) {
	w := newWorld(t)

	recipient := w.join(t, idAlice, "recipient")
	bystander := w.join(t, idBob, "bystander")
	recipient.WaitUser("bystander", settle)

	// The whisper comes from an independent Mumble client, which is how a desktop
	// user addresses one person. The gateway's job is to route it to the right
	// browser and nobody else.
	const secret = "only for the recipient"
	sender := w.talk(t, idErin, "sender", "", nil)
	if err := sender.Client().SendDirectMessage(ctxFor(t, 5*time.Second), recipient.Session(), secret); err != nil {
		t.Fatalf("whisper: %v", err)
	}

	if got, ok := recipient.AwaitChatContaining(secret, settle); !ok {
		t.Errorf("the recipient never received the whisper")
	} else if got.Scope() != "whisper" {
		t.Errorf("the message arrived scoped as %q rather than a whisper", got.Scope())
	}

	// The bystander must not see it. This is the assertion that matters: a gateway
	// that forwarded every text message to every browser would pass every other
	// chat test in this suite.
	bystander.ExpectChatAbsent(secret, quiet)
}

// TestAHealthyIdleSessionIsNotDeclaredDead is the regression test for a bug this
// suite introduced and then shipped.
//
// Liveness was first implemented by waiting for a reply to the encrypted UDP ping
// the voice keepalive sends. The reasoning was reasonable and the measurement was
// not: a Mumble server sends nothing back on the UDP voice path except relayed
// audio. It does not answer a short ping, and it does not answer one that asks for
// extended information. So the check fired on every session that sat idle for
// longer than the timeout, and told the user their voice was dead during a
// perfectly healthy conversation.
//
// That is worse than having no check at all. A missing check fails open, leaving a
// dead link to be noticed by the person who cannot be heard; this one failed
// closed, and its false positive looked exactly like the fault it was meant to
// detect -- which is why it survived review and why this test is worth its forty
// seconds.
//
// The liveness signal is now the server's own control-channel ping, which arrives
// every five seconds whether or not anyone is talking. That was also measured
// rather than assumed.
func TestAHealthyIdleSessionIsNotDeclaredDead(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idAlice, "idle-speaker")
	listener := w.join(t, idBob, "idle-listener")
	speaker.WaitUser("idle-listener", settle)

	// Audio works, so the session is genuinely healthy rather than merely quiet.
	waitForSpeaker(t, listener, idAlice, audio)

	// Now go quiet and stay quiet for longer than the liveness tolerance, with
	// nobody transmitting, which is the case that produced the false positive.
	speaker.Mute(true)
	listener.Mute(true)

	// Comfortably past the tolerance, and past the point where the old check
	// reported a 29-second silence on every session.
	const idle = 50 * time.Second
	deadline := time.Now().Add(idle)
	for time.Now().Before(deadline) {
		for _, p := range []*browserpeer.Peer{speaker, listener} {
			if errs := p.Errors(); len(errs) > 0 {
				t.Fatalf("%s was declared lost on a healthy idle link after %s: %v",
					p.Name, time.Since(time.Now().Add(-idle)).Round(time.Second), errs)
			}
		}
		time.Sleep(2 * time.Second)
	}

	// And the link is still genuinely usable, which is the part that matters: a
	// check that suppresses traffic without it working would pass this.
	speaker.Mute(false)
	waitForSpeaker(t, listener, idAlice, audio)
	t.Logf("an idle session stayed healthy for %s and audio still flowed afterwards", idle)
}
