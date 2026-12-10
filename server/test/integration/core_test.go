package integration

import (
	"testing"

	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// TestJoinSyncRoster: three clients join one after another; each ends up
// with the same roster, a late joiner's snapshot contains everyone, and a
// leaver is removed from everyone's view with REMOVE_REASON_LEFT.
func TestJoinSyncRoster(t *testing.T) {
	w := newWorld(t)
	a := w.Client(t, "alice")
	b := w.Client(t, "bob")
	c := w.Client(t, "carol")

	// carol's snapshot already had alice and bob; the others learn deltas.
	if st := c.State(); st.UserNamed("alice") == nil || st.UserNamed("bob") == nil || len(st.Users) != 3 {
		t.Fatalf("carol's snapshot: %d users %v", len(st.Users), st.SortedUsers())
	}
	for _, cl := range []*neoclient.Client{a, b, c} {
		cl.AwaitState(t, wait, "three users", func(s *neoclient.State) bool { return len(s.Users) == 3 })
		st := cl.State()
		if !st.Synced || st.Channels[0] == nil {
			t.Fatalf("%s: not synced or no root channel", st.Self().GetName())
		}
		for _, cl2 := range []*neoclient.Client{a, b, c} {
			u := st.Users[cl2.Session()]
			if u == nil || u.GetName() != cl2.Self().GetName() || u.GetChannelId() != 0 ||
				u.GetFingerprint() != string(cl2.Fingerprint()) {
				t.Fatalf("%s sees session %d as %v", st.Self().GetName(), cl2.Session(), u)
			}
		}
	}
	if a.Session() == b.Session() || b.Session() == c.Session() {
		t.Fatal("sessions reused")
	}

	bs := b.Session()
	b.Close()
	for _, cl := range []*neoclient.Client{a, c} {
		rm := neoclient.Await(t, cl, wait, func(m *pb.UserRemoved) bool { return m.Session == bs })
		if rm.Reason != pb.RemoveReason_REMOVE_REASON_LEFT {
			t.Errorf("bob removed with %v, want LEFT", rm.Reason)
		}
		if err := cl.WaitGone("bob", wait); err != nil {
			t.Fatal(err)
		}
	}
}

// TestChannelMoves: users move between channels by themselves, and a user
// with Move permission (the superuser) moves someone else; everyone sees
// each move.
func TestChannelMoves(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	a := w.Client(t, "alice")
	b := w.Client(t, "bob")

	lobby := mkChannel(t, root, 0, "Lobby")
	games := mkChannel(t, root, lobby, "Games")
	for _, cl := range []*neoclient.Client{a, b} {
		cl.AwaitState(t, wait, "channels", func(s *neoclient.State) bool {
			g := s.Channels[games]
			return s.Channels[lobby] != nil && g != nil && g.GetParent() == lobby && g.GetName() == "Games"
		})
	}

	move(t, a, lobby, b, root)
	move(t, b, games, a, root)

	// The superuser moves alice into Games; she is told who did it.
	mark := a.Mark()
	if _, err := root.Request(ctx(t), &pb.UserStateChange{Session: a.Session(), ChannelId: u32(games)}); err != nil {
		t.Fatalf("admin move: %v", err)
	}
	as := a.Session() // predicates run under the client's lock: no client calls inside
	us := neoclient.AwaitSince(t, a, mark, wait, func(m *pb.UserState) bool {
		return m.Session == as && m.ChannelId != nil && *m.ChannelId == games
	})
	if us.Actor != root.Session() {
		t.Errorf("move actor = %d, want %d", us.Actor, root.Session())
	}
	b.AwaitState(t, wait, "alice in Games", func(s *neoclient.State) bool {
		return s.Users[a.Session()].GetChannelId() == games
	})

	// An ordinary user may not move someone else.
	_, err := b.Request(ctx(t), &pb.UserStateChange{Session: a.Session(), ChannelId: u32(0)})
	if neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob moving alice: %v, want PERMISSION_DENIED", err)
	}

	// Moving into a channel that does not exist fails without side effects.
	_, err = a.Request(ctx(t), &pb.UserStateChange{Session: a.Session(), ChannelId: u32(999)})
	if neoclient.CodeOf(err) != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("move to a missing channel: %v, want NOT_FOUND", err)
	}
	if a.Self().GetChannelId() != games {
		t.Fatal("failed move changed the channel")
	}
}

// TestTextMessages: channel messages reach that channel's occupants only,
// tree messages reach the subtree, private messages one session; the sender
// never gets an echo.
func TestTextMessages(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	red := mkChannel(t, root, 0, "Red")
	redSub := mkChannel(t, root, red, "RedSub")
	blue := mkChannel(t, root, 0, "Blue")
	a := w.Client(t, "alice")
	b := w.Client(t, "bob")
	c := w.Client(t, "carol")
	d := w.Client(t, "dave")
	move(t, a, red, b, c, d)
	move(t, b, red, a, c, d)
	move(t, c, redSub, a, b, d)
	move(t, d, blue, a, b, c)

	// Channel: only Red's occupants (bob), not RedSub or Blue.
	if err := a.Chat(ctx(t), "to red", red); err != nil {
		t.Fatal(err)
	}
	m := b.AwaitChat(t, "to red", wait)
	if m.Actor != a.Session() || len(m.ChannelIds) != 1 || m.ChannelIds[0] != red {
		t.Fatalf("channel message %v", m)
	}
	// eve, in root, talks to her own channel: nobody in Red hears it.
	if err := w.Client(t, "eve").Chat(ctx(t), "to root"); err != nil {
		t.Fatal(err)
	}
	// Tree: Red and RedSub (bob, carol), sent from outside it.
	if _, err := d.Request(ctx(t), &pb.TextMessageSend{TreeIds: []uint32{red}, Message: "red tree"}); err != nil {
		t.Fatal(err)
	}
	b.AwaitChat(t, "red tree", wait)
	c.AwaitChat(t, "red tree", wait)
	// Private: dave -> carol only.
	if _, err := d.Request(ctx(t), &pb.TextMessageSend{Sessions: []uint32{c.Session()}, Message: "psst"}); err != nil {
		t.Fatal(err)
	}
	pm := c.AwaitChat(t, "psst", wait)
	if len(pm.Sessions) != 1 || pm.Sessions[0] != c.Session() || pm.Actor != d.Session() {
		t.Fatalf("private message %v", pm)
	}

	none := func(substr string) func(*pb.TextMessage) bool {
		return func(m *pb.TextMessage) bool { return m.Message == substr }
	}
	neoclient.ExpectNone(t, c, quiet, none("to red"))
	neoclient.ExpectNone(t, d, quiet, none("to red"))
	neoclient.ExpectNone(t, a, quiet, none("to red"))
	neoclient.ExpectNone(t, a, quiet, none("psst"))
	neoclient.ExpectNone(t, b, quiet, none("psst"))
	neoclient.ExpectNone(t, d, quiet, none("red tree"))
	neoclient.ExpectNone(t, a, quiet, none("to root"))

	// Text over the length limit is refused.
	long := make([]byte, w.Config().TextMessageLength+1)
	for i := range long {
		long[i] = 'x'
	}
	if _, err := a.Request(ctx(t), &pb.TextMessageSend{ChannelIds: []uint32{red}, Message: string(long)}); neoclient.CodeOf(err) != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("over-long text: %v, want TEXT_TOO_LONG", err)
	}
}

// TestTemporaryChannelLifecycle: any user may create a temporary channel
// (MakeTempChannel is a default permission), is moved into it, others see
// it, and it disappears when the last user leaves. It is never persisted.
func TestTemporaryChannelLifecycle(t *testing.T) {
	w := newWorld(t)
	a := w.Client(t, "alice")
	b := w.Client(t, "bob")

	r, err := neoclient.Call[*pb.Result](ctx(t), a, &pb.ChannelCreate{Parent: 0, Name: "Huddle", Temporary: true})
	if err != nil {
		t.Fatalf("create temporary channel: %v", err)
	}
	tmp := r.ChannelId
	b.AwaitState(t, wait, "temporary channel with alice in it", func(s *neoclient.State) bool {
		ch := s.Channels[tmp]
		return ch != nil && ch.GetTemporary() && ch.GetName() == "Huddle" && s.Users[a.Session()].GetChannelId() == tmp
	})
	// A temporary channel cannot hold permanent subchannels.
	_, err = a.Request(ctx(t), &pb.ChannelCreate{Parent: tmp, Name: "Perm"})
	if code := neoclient.CodeOf(err); code != pb.Code_CODE_TEMPORARY_CHANNEL && code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("permanent child of a temporary channel: %v", err)
	}

	move(t, b, tmp, a)
	move(t, a, 0, b)
	// bob is still inside: the channel stays.
	neoclient.ExpectNone(t, a, quiet, func(m *pb.ChannelRemoved) bool { return m.ChannelId == tmp })

	move(t, b, 0, a)
	for _, cl := range []*neoclient.Client{a, b} {
		neoclient.Await(t, cl, wait, func(m *pb.ChannelRemoved) bool { return m.ChannelId == tmp })
		if cl.Channel(tmp) != nil {
			t.Fatalf("temporary channel still in the state after ChannelRemoved")
		}
	}

	// A temporary channel also goes when its only occupant disconnects, and
	// a restart never brings one back.
	r, err = neoclient.Call[*pb.Result](ctx(t), b, &pb.ChannelCreate{Parent: 0, Name: "Gone", Temporary: true})
	if err != nil {
		t.Fatal(err)
	}
	gone := r.ChannelId
	a.AwaitState(t, wait, "second temporary channel", func(s *neoclient.State) bool { return s.Channels[gone] != nil })
	b.Close()
	neoclient.Await(t, a, wait, func(m *pb.ChannelRemoved) bool { return m.ChannelId == gone })
}

// TestChannelsPersistAcrossRestart: permanent channels, their tree and links
// survive a restart (sqlite in the data dir); temporary channels do not.
func TestChannelsPersistAcrossRestart(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	lobby := mkChannel(t, root, 0, "Lobby")
	games := mkChannel(t, root, lobby, "Games")
	music := mkChannel(t, root, 0, "Music")
	link(t, root, games, music)
	if _, err := root.Request(ctx(t), &pb.ChannelUpdate{ChannelId: music, Description: strp("tunes")}); err != nil {
		t.Fatal(err)
	}
	a := w.Client(t, "alice")
	if _, err := neoclient.Call[*pb.Result](ctx(t), a, &pb.ChannelCreate{Parent: lobby, Name: "Temp", Temporary: true}); err != nil {
		t.Fatal(err)
	}

	w.Restart(t)

	b := w.Client(t, "bob")
	st := b.State()
	if len(st.Channels) != 4 {
		t.Fatalf("after restart: %d channels, want root + 3: %v", len(st.Channels), st.Channels)
	}
	if ch := st.Channels[lobby]; ch.GetName() != "Lobby" || ch.GetParent() != 0 {
		t.Fatalf("Lobby after restart: %v", ch)
	}
	if ch := st.Channels[games]; ch.GetName() != "Games" || ch.GetParent() != lobby || !contains(ch.Links, music) {
		t.Fatalf("Games after restart: %v", ch)
	}
	if ch := st.Channels[music]; ch.GetName() != "Music" || !contains(ch.Links, games) ||
		(ch.GetDescription() != "tunes" && len(ch.DescriptionHash) == 0) {
		t.Fatalf("Music after restart: %v", ch)
	}
	if st.ChannelNamed("Temp") != nil {
		t.Fatal("temporary channel survived the restart")
	}

	// New channels do not reuse ids.
	root2 := w.admin(t, "root")
	if id := mkChannel(t, root2, 0, "Fresh"); id == lobby || id == games || id == music {
		t.Fatalf("channel id %d reused after restart", id)
	}
}

func contains(s []uint32, v uint32) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

func strp(s string) *string { return &s }
