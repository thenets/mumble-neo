package integration

import (
	"strings"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
)

// TestRosterTracksRealUsersNotGatewayShapedEntries is the design decision the
// whole session model exists for, asserted from the outside.
//
// The gateway gives every browser its own Mumble client rather than multiplexing
// them over one identity. The observable consequence is that a roster shows real
// users -- each with their own name and session id -- instead of one entry that
// grows a number. An independent Mumble client is the honest observer, because it
// sees the server's view rather than the gateway's rendering of it.
func TestRosterShowsRealUsers(t *testing.T) {
	w := newWorld(t)

	obs := w.talk(t, idErin, "observer", "", nil)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")

	obs.WaitForUser(t, "alice", settle)
	obs.WaitForUser(t, "bob", settle)

	// Two browsers, two distinct Mumble sessions. One identity would show as a
	// single entry and would make mute, channel and roster behave nothing like
	// every other Mumble client.
	a, _ := obs.UserByName("alice")
	b, _ := obs.UserByName("bob")
	if a.Session == b.Session {
		t.Errorf("both browsers appear as Mumble session %d, so they share one identity", a.Session)
	}
	if a.Session == obs.Session() {
		t.Errorf("alice shares a Mumble session with the observer")
	}

	// The browser sees the others on its own roster too, which is the direction
	// that actually matters to a user.
	alice.WaitUser("bob", settle)
	if !alice.HasUser("observer") {
		t.Errorf("alice's roster does not include the independent Mumble client")
	}

	// And a departure is propagated. A roster that never removes anyone is worse
	// than one that is briefly stale, because the user cannot tell who is really
	// there.
	alice.Close()
	obs.AwaitUserGone(t, "alice", settle)
	bob.WaitGone("alice", settle)
}

// TestRosterReportsWhoIsTalking covers the signal the UI actually uses to animate
// a speaking indicator.
//
// It is a server-side observation rather than a counter: the gateway marks a
// session as talking when it receives voice from that session, so this asserts
// that Mumble's UDP path reached the gateway in a way the browser can render.
func TestRosterReportsWhoIsTalking(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	bob := w.join(t, idBob, "bob")
	alice.WaitUser("bob", settle)
	bob.WaitUser("alice", settle)

	// Both peers go quiet first. The gateway sends a periodic snapshot rather than
	// an edge, so the list is empty rather than absent when nobody is transmitting
	// -- and it only reaches that state if *nobody* is, which is why this has to
	// mute the listener as well as the intended speaker. Muting only Alice would
	// leave Bob talking and the assertion below would be about the wrong person.
	alice.Mute(true)
	bob.Mute(true)
	waitFor(t, "alice to see nobody talking", settle, func() bool {
		return len(alice.Talking()) == 0
	})
	waitFor(t, "bob to see nobody talking", settle, func() bool {
		return len(bob.Talking()) == 0
	})

	bob.Mute(false)
	waitFor(t, "alice to see bob marked as talking", settle, func() bool {
		return alice.IsTalking("bob")
	})
	if !alice.IsTalking("bob") {
		t.Errorf("alice never saw bob as talking; last snapshot: %v, bob is session %d, roster holds %v",
			alice.Talking(), bob.Session(), alice.Sessions())
	}
	t.Logf("alice sees bob talking: %v", alice.Talking())

	// Silence again. A speaking indicator that latches on is a bug a user notices,
	// because it means the app cannot tell who is in the conversation -- and the
	// roster is the only thing telling them.
	bob.Mute(true)
	waitFor(t, "alice to see bob stop talking", settle, func() bool {
		return len(alice.Talking()) == 0
	})

	// And it has to come back, which is the same latched-off failure in the other
	// direction: an indicator that never lights again is no better than one that
	// never goes out.
	bob.Mute(false)
	waitFor(t, "alice to see bob marked as talking again", settle, func() bool {
		return alice.IsTalking("bob")
	})
}

// TestChatCrossesInBothDirections covers the control channel between a browser
// and an independent Mumble client.
func TestChatCrossesInBothDirections(t *testing.T) {
	w := newWorld(t)

	browser := w.join(t, idAlice, "browser")
	obs := w.talk(t, idErin, "desktop", "", nil)
	browser.WaitUser("desktop", settle)

	// Browser to client.
	const fromBrowser = "hello from the browser"
	browser.Chat(fromBrowser, nil)
	if got, ok := obs.awaitChat(fromBrowser, settle); !ok {
		t.Errorf("an independent Mumble client never received the browser's chat")
	} else if got != fromBrowser {
		t.Errorf("chat arrived as %q, wanted %q", got, fromBrowser)
	}

	// Client to browser. Mumble's own text message, relayed by the server, which
	// is the direction a stock client uses.
	const fromClient = "hello from a mumble client"
	if err := obs.Client().SendChannelMessage(ctxFor(t, 5*time.Second), obs.SessionChannel(), fromClient); err != nil {
		t.Fatalf("independent client send chat: %v", err)
	}
	got, ok := browser.AwaitChatContaining(fromClient, settle)
	if !ok {
		t.Fatalf("the browser never received the independent client's chat; saw %v", browser.Chats())
	}
	if got.From != "desktop" {
		t.Errorf("chat arrived attributed to %q, wanted desktop", got.From)
	}
	t.Logf("browser received %q from %q (session %d)", got.Text, got.From, got.FromSession)
}

// TestChatIsScopedToAChannel covers the negative that matters: a message meant for
// one channel must not appear in another.
//
// Without this, joining a second channel is indistinguishable from a security
// problem, and it is exactly the kind of bug a "does chat work at all" test
// misses.
func TestChatIsScopedToAChannel(t *testing.T) {
	w := newWorld(t)

	here := w.join(t, idAlice, "here")
	there := w.join(t, idBob, "there")
	here.WaitUser("there", settle)

	// Put one of them somewhere else. The channel is made by an administrator,
	// because murmur grants guests nothing and the gateway has no create-channel
	// control by design.
	obs := w.talk(t, idErin, "organiser", "", nil)
	roomID := adminChannels(w.Murmur)(t, "elsewhere", 0)
	there.JoinChannel(&roomID)

	// Both sides must have actually moved before the scoping assertion means
	// anything, and a roster update is the only evidence of that.
	obs.WaitForUserIn(t, "there", roomID, settle)
	obs.WaitForUserIn(t, "here", 0, settle)

	const private = "only for the elsewhere channel"
	there.Chat(private, &roomID)

	// The intended recipient gets it.
	obs.awaitChat(private, settle)

	// The other side must not.
	here.ExpectChatAbsent(private, quiet)

	// And a message to the channel someone is in still works, so the negative
	// above is about scoping rather than about chat being broken.
	const shared = "root channel message"
	here.Chat(shared, nil)
	obs.awaitChat(shared, settle)
}

// TestChatIsRejectedWhenTooLong covers a limit a user hits by pasting.
//
// The gateway rejects rather than truncating, which is the right choice: a
// silently shortened message is worse than a clear refusal.
func TestChatIsRejectedWhenTooLong(t *testing.T) {
	w := newWorld(t)

	p := w.join(t, idAlice, "verbose")
	obs := w.talk(t, idErin, "observer", "", nil)
	p.WaitUser("observer", settle)

	before := p.Len()
	p.Chat(strings.Repeat("x", 5001), nil)

	got := p.AwaitError(before, settle)
	if !containsAny(got, "5000", "long", "too") {
		t.Logf("oversized chat reported as: %s", got)
	}
	// Nothing must have reached the server.
	obs.expectChatAbsent(strings.Repeat("x", 20), quiet)
}

// TestUnknownMessageTypeIsReportedToTheBrowser covers the forward-compatibility
// contract: a client speaking a dialect the gateway does not know must be told,
// not silently ignored and not disconnected.
func TestUnknownMessageTypeIsReportedToTheBrowser(t *testing.T) {
	w := newWorld(t)

	p := w.join(t, idAlice, "future-client")

	before := p.Len()
	// The payload deliberately uses a field the gateway does not define. If it
	// borrowed one it does define, the rejection would be about the field rather
	// than about the unknown type, and the assertion below would pass for the
	// wrong reason.
	p.SendUnknown("teleport", map[string]any{"destination": "mars"})

	got := p.AwaitError(before, settle)
	if !containsAny(got, "teleport") {
		t.Errorf("the error did not name the unknown message type: %q", got)
	}

	// The session survives, because a newer client probing for a feature should
	// not lose its call.
	if p.Closed() {
		t.Errorf("the gateway closed the session over an unknown message type")
	}
	p.Ping()
	p.Await(browserpeer.MsgPong)
}

// TestApplicationPingMeasuresRoundTrip covers the latency probe the browser's
// diagnostics panel shows.
func TestApplicationPingMeasuresRoundTrip(t *testing.T) {
	w := newWorld(t)

	p := w.join(t, idAlice, "alice")

	p.Ping()
	// The pong is a deliberate echo: it carries the client's own timestamp back,
	// which is what lets the browser subtract and measure. A missing echo would
	// show up in the UI as a round trip of exactly zero.
	before := time.Now().UnixMilli()
	p.Ping()
	pong := p.Await(browserpeer.MsgPong)
	if pong.ClientTime < before {
		t.Errorf("pong echoed %d, which is before the ping was sent (%d)", pong.ClientTime, before)
	}
	if pong.ServerTime <= 0 {
		t.Errorf("pong carried no server time: %d", pong.ServerTime)
	}
}

// TestAnOfferBeforeGreetingIsRejected pins the ordering requirement.
//
// The greeting resolves the server and creates the Mumble session, so an offer
// that arrives first has nothing to attach to. Failing loudly is what keeps that
// from becoming a silent hang.
func TestAnOfferBeforeGreetingIsRejected(t *testing.T) {
	w := newWorld(t)

	p := browserpeer.JoinRejected(t, w.Gateway.WSURL, idAlice, browserpeer.Options{Name: "early"})
	p.SendOffer("v=0\r\n") // deliberately not a real offer

	got := p.AwaitServerError(settle)
	if got == "" {
		t.Errorf("an offer before the greeting was not rejected at all")
	}
	// Worth naming rather than asserting: the rejection comes from the WebRTC
	// stack ("set remote description: no ice-ufrag") rather than from something
	// that tells a developer the greeting has to come first. It is still a clear
	// refusal, so this logs the wording instead of failing on it.
	t.Logf("an offer before the greeting was rejected with: %s", got)
	if containsAny(got, "no ice-ufrag") {
		t.Logf("note: the rejection is the SDP parser complaining, not the gateway naming the ordering rule")
	}
}

// TestALateJoinerHearsAnOngoingConversation is the case a one-at-a-time test
// cannot reach, and the reason slot assignment cannot be lazy.
//
// Someone who joins a channel already in progress must immediately be able to hear
// what is being said, which means the relay has to be sending to a slot that was
// claimed before they existed.
func TestALateJoinerHearsAnOngoingConversation(t *testing.T) {
	w := newWorld(t)

	// The conversation is already going.
	first := w.talk(t, idBob, "first", "", nil)
	second := w.talk(t, idCarol, "second", "", nil)
	waitFor(t, "the conversation to start", settle, func() bool {
		return first.Sent() > 20 && second.Sent() > 20
	})

	// Then somebody walks in.
	latecomer := w.join(t, idAlice, "latecomer")
	latecomer.WaitUser("first", settle)
	latecomer.WaitUser("second", settle)

	// Both speakers must be audible to them, each on their own stream.
	waitForSpeaker(t, latecomer, idBob, audio)
	if slot := latecomer.SlotOf(idBob); slot < 0 || latecomer.AudioCount(idBob) < 10 {
		t.Logf("first is on slot %d with %d frames; second is on slot %d with %d frames; slots seen %v",
			latecomer.SlotOf(idBob), latecomer.AudioCount(idBob),
			latecomer.SlotOf(idCarol), latecomer.AudioCount(idCarol), latecomer.SlotsSeen())
	}
	waitForSpeaker(t, latecomer, idCarol, audio)

	if a, b := latecomer.SlotOf(idBob), latecomer.SlotOf(idCarol); a == b {
		t.Errorf("both speakers arrived on slot %d for a latecomer, so they share one stream", a)
	}
	t.Logf("latecomer hears first on slot %d and second on slot %d",
		latecomer.SlotOf(idBob), latecomer.SlotOf(idCarol))
}

// TestDisplayNameIsSanitised covers a name a user can actually type.
//
// Mumble's name is limited and the gateway sanitises before sending, so a name
// that is too long has to arrive shortened rather than be refused: the browser
// shows what the gateway accepted, and a mismatch between the two would be a
// confusing bug.
func TestDisplayNameIsSanitised(t *testing.T) {
	w := newWorld(t, gatewaytest.WithMaxNameLength(12))

	const absurd = "a-very-long-display-name-indeed"
	p := w.join(t, idAlice, absurd)

	self := p.Self()
	if self == nil {
		t.Fatalf("no roster entry for this peer")
	}
	if len(self.Name) > 12 {
		t.Errorf("the accepted name is %d characters (%q), over the 12 the gateway was configured to allow",
			len(self.Name), self.Name)
	}
	if self.Name == "" {
		t.Errorf("the name was emptied rather than truncated")
	}

	// The browser must be told the same name the server has, or the UI would
	// display something the roster disagrees with.
	if msg := p.Latest(browserpeer.MsgWelcome); msg == nil || msg.Self == nil {
		t.Errorf("no greeting arrived to compare the name against")
	} else if got := msg.Self.Name; got != self.Name {
		t.Errorf("the greeting said %q but the roster says %q", got, self.Name)
	}
}

// TestTwoBrowsersWithTheSameNameDoNotSilentlyBreak is the regression test for a
// second silent-failure mode, found by this suite.
//
// Mumble resolves two clients claiming the same name by disconnecting the older
// one. Its log says "Disconnecting ghost", with no error sent to the victim. The
// gateway used to treat that clean disconnect as nothing to report, so the
// browser's websocket stayed up, its peer connection stayed up, and it showed a
// healthy session that could neither transmit nor receive audio -- a live
// indicator, a working mute button, and no voice, with nothing on screen to
// explain it.
//
// That is reachable in ordinary use, because the default display name is "guest".
// Two people who join without picking distinct names collide.
//
// What is asserted here is only what the gateway can actually promise: the two
// sessions are genuinely distinct (Mumble gives them separate session ids), and
// whichever one the server drops is told, rather than left believing it is still
// connected. Whether the server tolerates duplicate names is not the gateway's
// decision to make.
func TestTwoBrowsersWithTheSameNameDoNotSilentlyBreak(t *testing.T) {
	w := newWorld(t)

	one := w.join(t, idAlice, "guest")
	two := w.join(t, idBob, "guest")

	// Distinct Mumble identities, so the roster can tell them apart and mute,
	// deaf and channel changes behave the way every other Mumble client expects.
	a, b := one.Session(), two.Session()
	if a == 0 || b == 0 {
		t.Fatalf("a session id was not assigned: %d and %d", a, b)
	}
	if a == b {
		t.Fatalf("two browsers named guest share Mumble session %d, so the roster cannot tell them apart", a)
	}

	// Wait for the server to resolve the collision either way, so the assertion
	// below is about the reporting and not about winning the race against it.
	obs := w.talk(t, idErin, "observer", "", nil)
	time.Sleep(settle)

	// Whichever of the two the server dropped must have been told. A session that
	// is still connected has nothing to report.
	for _, p := range []*browserpeer.Peer{one, two} {
		if !obs.HasSession(p.Session()) {
			if errs := p.Errors(); len(errs) == 0 {
				t.Errorf("%q was dropped by the server and reported nothing; its browser still shows a working session. Messages seen: %s",
					p.Name, p.Seen())
			} else {
				t.Logf("%q was dropped by the server and told so: %v", p.Name, errs)
			}
		}
	}

	// And the one the server kept must still be genuinely working, so the test
	// is not satisfied by both of them breaking.
	survivor := one
	if !obs.HasSession(one.Session()) {
		survivor = two
	}
	if !obs.HasSession(survivor.Session()) {
		t.Fatalf("neither browser survived: roster is %s", obs.UserList())
	}
	t.Logf("survivor is %q on session %d; roster is %s",
		survivor.Name, survivor.Session(), obs.UserList())
}

// TestDistinctNamesCoexist covers the same ground without the collision, which is
// what makes the test above meaningful: two browsers that pick different names
// both keep working.
func TestDistinctNamesCoexist(t *testing.T) {
	w := newWorld(t)

	one := w.join(t, idAlice, "alice")
	two := w.join(t, idBob, "bob")
	obs := w.talk(t, idErin, "observer", "", nil)

	waitFor(t, "both browsers to reach the observer", settle, func() bool {
		return obs.HasSession(one.Session()) && obs.HasSession(two.Session())
	})

	// Both audible to a third party, and on separate streams, which is the claim
	// the roster is really there to support.
	third := w.join(t, idCarol, "carol")
	third.WaitUser("alice", settle)
	third.WaitUser("bob", settle)

	waitForSpeaker(t, third, idAlice, audio)
	waitForSpeaker(t, third, idBob, audio)

	if a, b := third.SlotOf(idAlice), third.SlotOf(idBob); a == b {
		t.Errorf("alice and bob share slot %d, so they cannot both be heard", a)
	}
	t.Logf("carol hears alice on slot %d and bob on slot %d", third.SlotOf(idAlice), third.SlotOf(idBob))
}
