package voice

import (
	"fmt"
	"slices"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// attackWorld is the voice-target DoS scenario: users spread over a channel
// tree, and attackers whose voice targets use the per-session maximum of
// entries (root + children + links + a group filter) and sessions. calls
// counts ACL/group callbacks.
type attackWorld struct {
	in    *Input
	calls int
}

const (
	attackChannels = 60
	attackUsers    = 300
	attackers      = 20
)

func newAttackWorld() *attackWorld {
	w := &attackWorld{in: &Input{MaxBandwidth: 72000}}
	w.in.Channels = append(w.in.Channels, Channel{ID: 0})
	for c := 1; c < attackChannels; c++ {
		ch := Channel{ID: model.ChannelID(c), Parent: model.ChannelID((c - 1) / 3)}
		if c%5 == 0 {
			ch.Links = []model.ChannelID{model.ChannelID(c - 1)}
		}
		w.in.Channels = append(w.in.Channels, ch)
	}
	w.in.CanSpeak = func(model.SessionID, model.ChannelID) bool { w.calls++; return true }
	w.in.CanWhisper = func(model.SessionID, model.ChannelID) bool { w.calls++; return true }
	w.in.InGroup = func(s model.SessionID, _ model.ChannelID, _ string) bool { w.calls++; return s%2 == 0 }
	for i := 1; i <= attackUsers; i++ {
		u := User{Session: model.SessionID(i), Channel: model.ChannelID(i % attackChannels), Sink: &discard{}}
		if i <= attackers {
			u.Targets = attackTargets(i)
		}
		w.in.Users = append(w.in.Users, u)
	}
	return w
}

// attackTargets fills MaxTargetEntries entries over 30 targets, every one
// rooted at the root channel with children, links and a group, plus
// MaxTargetSessions whispered sessions.
func attackTargets(seed int) []VoiceTarget {
	var vts []VoiceTarget
	sessions := MaxTargetSessions
	for e := 0; e < MaxTargetEntries; e++ {
		id := uint8(1 + e%30)
		if len(vts) < int(id) {
			vts = append(vts, VoiceTarget{ID: id})
		}
		te := TargetEntry{HasChannel: true, Channel: model.ChannelID(e % 3), Children: true, Links: true,
			Group: fmt.Sprintf("g%d-%d", seed, e%MaxTargetGroups)}
		for k := 0; k < 2 && sessions > 0; k++ {
			te.Sessions = append(te.Sessions, model.SessionID(1+(seed*7+e*3+k)%attackUsers))
			sessions--
		}
		vts[id-1].Entries = append(vts[id-1].Entries, te)
	}
	return vts
}

// TestBuildCachesVoiceTargets: rebuilding with nothing that affects target
// resolution changed (a mute, a version bump, an unrelated target edit)
// re-resolves no unchanged voice target, so a client forcing rebuilds costs
// O(users), not O(targets x audience) ACL and group evaluations.
func TestBuildCachesVoiceTargets(t *testing.T) {
	w := newAttackWorld()
	bl := NewBuilder()
	first := bl.Build(w.in)
	cold := w.calls
	if cold == 0 {
		t.Fatal("no callbacks on the first build")
	}

	// Steady state: version bump and a sender's self-mute.
	w.calls = 0
	w.in.Version++
	w.in.Users[attackers+5].SelfMute = true
	snap := bl.Build(w.in)
	speakCalls := w.calls // target 0 still asks CanSpeak for linked channels
	if speakCalls > attackUsers {
		t.Fatalf("steady rebuild made %d callbacks (cold build %d); want <= %d", speakCalls, cold, attackUsers)
	}
	for s := 1; s <= attackers; s++ {
		for id := uint8(1); id <= 30; id++ {
			a, errA := first.Recipients(model.SessionID(s), id)
			b, errB := snap.Recipients(model.SessionID(s), id)
			if (errA == nil) != (errB == nil) || fmt.Sprint(a) != fmt.Sprint(b) {
				t.Fatalf("session %d target %d: cached %v (%v), fresh %v (%v)", s, id, b, errB, a, errA)
			}
		}
	}

	// One attacker redefines one target: only that target is resolved.
	w.calls = 0
	w.in.Users[0].Targets[0].Entries = w.in.Users[0].Targets[0].Entries[:1]
	bl.Build(w.in)
	if w.calls > speakCalls+cold/(attackers*MaxTargetEntries)*2+attackUsers {
		t.Fatalf("one target edit cost %d callbacks", w.calls)
	}

	// A permission change invalidates everything.
	w.calls = 0
	w.in.PermEpoch++
	bl.Build(w.in)
	if w.calls < cold/2 {
		t.Fatalf("PermEpoch change re-resolved only %d callbacks of %d", w.calls, cold)
	}
	// Even a full re-resolution is bounded per attacker by the group cap
	// (each member evaluated once per group and channel), one Whisper check
	// per channel, and the whispered sessions, plus target 0's Speak checks.
	bound := attackers*(MaxTargetGroups*attackUsers+attackChannels+MaxTargetSessions) + attackUsers
	if w.calls > bound {
		t.Fatalf("full re-resolution made %d callbacks, bound %d", w.calls, bound)
	}
}

// TestBuildTargetCacheFollowsWorld: moves, deafness, listens and channel
// links invalidate cached recipients.
func TestBuildTargetCacheFollowsWorld(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1, Targets: []VoiceTarget{{ID: 1, Entries: []TargetEntry{{HasChannel: true, Channel: 4}}}}})
	w.user(User{Session: 2, Channel: 4})
	w.user(User{Session: 3, Channel: 3})
	check := func(want ...model.SessionID) {
		t.Helper()
		// Same PermEpoch every time: only the world itself may invalidate.
		got, err := w.builder.Build(&w.in).Recipients(1, 1)
		if err != nil {
			t.Fatal(err)
		}
		var ids []model.SessionID
		for _, r := range got {
			ids = append(ids, r.Session)
		}
		slices.Sort(ids)
		if fmt.Sprint(ids) != fmt.Sprint(want) {
			t.Fatalf("recipients %v, want %v", ids, want)
		}
	}
	check(2)
	w.get(3).Channel = 4
	check(2, 3)
	w.get(2).SelfDeaf = true
	check(3)
	w.get(2).SelfDeaf = false
	w.get(3).Channel = 3
	w.get(3).Listening = []model.ChannelID{4}
	check(2, 3)
	w.get(3).Listening = nil
	w.get(1).Targets[0].Entries[0].Links = true
	check(2)
	w.in.Channels[4].Links = []model.ChannelID{3} // link 4 to 3 (which links to 2 and 1)
	check(2, 3)
}

// BenchmarkBuildVoiceTargetAttack measures a snapshot rebuild with
// `attackers` sessions each holding the maximum voice targets, in the steady
// state an attacker can force (VoiceTargetSet / self-mute churn) and when
// the world changes (a move invalidates every cached target).
func BenchmarkBuildVoiceTargetAttack(b *testing.B) {
	for _, mode := range []string{"steady", "target-edit", "world-change"} {
		b.Run(mode, func(b *testing.B) {
			w := newAttackWorld()
			bl := NewBuilder()
			bl.Build(w.in)
			w.calls = 0
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w.in.Version++
				switch mode {
				case "target-edit":
					u := &w.in.Users[i%attackers]
					u.Targets = attackTargets(i)
				case "world-change":
					u := &w.in.Users[attackers+i%10]
					u.Channel = model.ChannelID((int(u.Channel) + 1) % attackChannels)
				}
				bl.Build(w.in)
			}
			b.ReportMetric(float64(w.calls)/float64(b.N), "callbacks/op")
		})
	}
}
