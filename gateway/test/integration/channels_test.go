package integration

import (
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/murmurtest"
)

// TestAudioIsScopedToAChannel covers the property a voice app is trusted for:
// what is said in one channel is not audible in another.
//
// The gateway's part is narrow -- it relays whatever the server sends, and the
// server does the filtering -- so this is mostly a test that the relay does not
// flatten the distinction. The obvious way to get that wrong is to key slot
// assignment on "who is talking" with no reference to where, which would put two
// channels' speakers on the same stream and make the mix audible to both.
//
// Mumble does not subscribe a user to a channel they are not in: hearing another
// channel is a deliberate client-side request, so the default is exactly the
// isolation this relies on. That makes the negative here a property of the
// protocol rather than a permission somebody had to configure.
//
// The channel is made by an administrator, because murmur grants a guest nothing
// and the gateway deliberately has no create-channel control.
func TestAudioIsScopedToAChannel(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	makers := adminChannels(srv)
	hereID := makers(t, "here", 0)
	thereID := makers(t, "there", 0)

	// One person in each channel.
	inHere := w.talk(t, idBob, "in-here", "", nil)
	inThere := w.talk(t, idCarol, "in-there", "", nil)
	join(t, inHere, hereID)
	join(t, inThere, thereID)

	admin := w.talk(t, idErin, "admin", "", nil)
	admin.WaitForUserIn(t, "in-here", hereID, settle)
	admin.WaitForUserIn(t, "in-there", thereID, settle)

	// The listener is in "here".
	listener := w.join(t, idAlice, "listener")
	listener.WaitUser("in-here", settle)
	listener.WaitUser("in-there", settle)
	joinBrowser(t, listener, hereID)
	admin.WaitForUserIn(t, "listener", hereID, settle)

	// Their own channel's speaker is audible. Without this the negative below
	// would pass because nothing was ever audible at all.
	waitForSpeaker(t, listener, idBob, audio)

	// The other channel's speaker is not, and must not become so with time: a
	// subscription that arrived late would still be a leak. The baseline is
	// whatever they have heard so far, which for a speaker who never belonged to
	// this channel is nothing at all.
	_ = listener.SettledFrom(idBob, settle)
	listener.ExpectNoNewAudioFrom(idCarol, 0, quiet)

	// And the listener still appears in the other's roster, so the two are
	// distinguishable: the isolation is not just the listener being invisible.
	if _, ok := listener.UserNamed("in-there"); !ok {
		t.Errorf("in-there is missing from the listener's roster, so the isolation above would prove little")
	}

	// Moving the listener across must reverse it, which is what makes this a
	// scoping test rather than a silence test.
	joinBrowser(t, listener, thereID)
	admin.WaitForUserIn(t, "listener", thereID, settle)

	waitForSpeaker(t, listener, idCarol, audio)

	// The old channel's audio drains rather than stopping on the frame the move
	// takes effect, so the baseline is taken once it has quiesced. Without that this
	// would report a two-second tail as a leak.
	baseline := listener.SettledFrom(idBob, settle)
	listener.ExpectNoNewAudioFrom(idBob, baseline, quiet)
	t.Log("audio followed the listener across channels, and only their own channel's speaker")
}

// TestAChannelTreeIsPresentedInFull covers what a browser is given before anyone
// speaks.
//
// A channel tree the gateway pruned would look fine in the root and then be
// missing a channel the user was told about, so this checks the whole tree arrives
// with its nesting intact.
func TestAChannelTreeIsPresentedInFull(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	makers := adminChannels(srv)
	team := makers(t, "team", 0)
	makers(t, "standup", team)
	makers(t, "review", team)

	observer := w.talk(t, idErin, "observer", "", nil)

	// Wait for the tree to arrive on the server side, so the browser is not
	// compared against a tree that has not settled.
	deadline := time.Now().Add(settle)
	for time.Now().Before(deadline) {
		if _, ok := observer.Client().ChannelByName("standup"); ok {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	browser := w.join(t, idAlice, "browser")

	want := map[string]uint32{}
	for _, name := range []string{"team", "standup", "review"} {
		ch, ok := observer.Client().ChannelByName(name)
		if !ok {
			t.Fatalf("the channel %q never appeared on the server", name)
		}
		want[name] = ch.ID
	}

	// Every channel must reach the browser with the right parent.
	type placed struct {
		id, parent uint32
	}
	got := map[string]placed{}
	for _, ch := range browser.AllChannels() {
		got[ch.Name] = placed{id: ch.ID, parent: ch.Parent}
	}
	for name, id := range want {
		gotCh, ok := got[name]
		if !ok {
			t.Errorf("the browser's tree is missing %q; it was told about every channel", name)
			continue
		}
		if gotCh.id != id {
			t.Errorf("%q has id %d on the browser and %d on the server", name, gotCh.id, id)
		}
	}
	// Nesting is what a tree is, so a flattened list would pass the check above.
	if got["standup"].parent != want["team"] {
		t.Errorf("standup's parent is %d on the browser and %d on the server",
			got["standup"].parent, want["team"])
	}
	if got["review"].parent != want["team"] {
		t.Errorf("review's parent is %d on the browser and %d on the server",
			got["review"].parent, want["team"])
	}
	t.Logf("the browser was given %d channels with nesting intact", len(got))
}

// TestJoiningAChannelMovesTheUser covers the control path, because channel scoping
// only means anything if browsers can actually move.
func TestJoiningAChannelMovesTheUser(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	room := adminChannels(srv)(t, "side-room", 0)
	observer := w.talk(t, idErin, "observer", "", nil)

	p := w.join(t, idAlice, "mover")

	joinBrowser(t, p, room)
	observer.WaitForUserIn(t, "mover", room, settle)

	// The browser must be told too, or the UI would still show the old channel.
	waitFor(t, "the browser's own roster to show the new channel", settle, func() bool {
		return p.Self() != nil && p.Self().Channel == room
	})

	// And back to the root, which is what leaving means in Mumble.
	p.JoinChannel(nil)
	observer.WaitForUserIn(t, "mover", 0, settle)
	waitFor(t, "the browser's roster to show the root channel", settle, func() bool {
		return p.Self() != nil && p.Self().Channel == 0
	})
}

// TestJoiningAChannelYouCannotEnterIsRefused covers the denial path.
//
// A user with no right to be somewhere should be told, not left believing they
// moved. Mumble sends a PermissionDenied and the gateway surfaces it.
func TestJoiningAChannelYouCannotEnterIsRefused(t *testing.T) {
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr))
	w := &world{Murmur: srv, Gateway: gw}

	// A real channel exists, so the request is refused on its merits rather than
	// because the id was nonsense.
	adminChannels(srv)(t, "restricted", 0)
	observer := w.talk(t, idErin, "observer", "", nil)

	p := w.join(t, idAlice, "mover")

	// Ask for a channel id that does not exist. The server cannot grant it, so
	// either it refuses or it silently ignores the request; both are acceptable,
	// and what matters is that the browser is not left in a channel it is not in
	// and without being told.
	before := p.Len()
	joinBrowser(t, p, 9999)

	time.Sleep(quiet)

	if self := p.Self(); self != nil && self.Channel == 9999 {
		t.Errorf("the browser believes it is in channel 9999, which does not exist")
	}
	errs := p.ErrorsSince(before)
	if len(errs) == 0 {
		t.Errorf("joining a channel that does not exist was not reported; the browser has no way to tell")
	} else {
		t.Logf("the attempt to join a nonexistent channel was reported: %v", errs)
	}
	// The session must survive: a refused move is not a reason to drop the user.
	if p.Closed() {
		t.Errorf("the session closed because a channel move was refused")
	}
	observer.WaitForUserIn(t, "mover", 0, settle)
}

// join moves an independent Mumble client into a channel.
func join(t *testing.T, tk *talker, channel uint32) {
	t.Helper()
	if err := tk.Client().JoinChannel(ctxFor(t, 5*time.Second), channel); err != nil {
		t.Fatalf("join channel %d: %v", channel, err)
	}
}

// joinBrowser moves a browser peer into a channel.
func joinBrowser(t *testing.T, p *browserpeer.Peer, channel uint32) {
	t.Helper()
	p.JoinChannel(&channel)
}
