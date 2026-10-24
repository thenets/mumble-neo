package voice

import (
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"unsafe"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/opus"
	"github.com/mumble-neo/server/internal/wire"
)

// fakeSink records what it is sent (copies) and can be told to refuse.
type fakeSink struct {
	mu        sync.Mutex
	max       int
	dgErr     error
	fbErr     error
	dgrams    [][]byte
	fallbacks [][]byte
	ptrs      []uintptr // address of each b handed in (buffer sharing checks)
	count     atomic.Int64
}

func newSink() *fakeSink { return &fakeSink{max: 1200} }

func (f *fakeSink) SendDatagram(b []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.dgErr != nil {
		return f.dgErr
	}
	f.dgrams = append(f.dgrams, slices.Clone(b))
	f.ptrs = append(f.ptrs, uintptr(unsafe.Pointer(&b[0])))
	f.count.Add(1)
	return nil
}

func (f *fakeSink) SendFallback(b []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fbErr != nil {
		return f.fbErr
	}
	f.fallbacks = append(f.fallbacks, slices.Clone(b))
	f.ptrs = append(f.ptrs, uintptr(unsafe.Pointer(&b[0])))
	f.count.Add(1)
	return nil
}

func (f *fakeSink) MaxDatagramSize() int { return f.max }

func (f *fakeSink) all() [][]byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append(slices.Clone(f.dgrams), f.fallbacks...)
}

func (f *fakeSink) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dgrams, f.fallbacks, f.ptrs = nil, nil, nil
}

// opus20 is a CELT FB 20 ms single-frame packet.
var opus20 = []byte{31 << 3, 0xaa, 0xbb, 0xcc}

func frame(target uint8, pos bool) []byte {
	v := wire.ClientVoice{Target: target, Seq: 0x1234, HasPos: pos, Pos: wire.Position{X: 1, Y: 2, Z: 3}, Opus: opus20}
	return v.AppendTo(nil)
}

// world is a test server: users with fake sinks plus the ACL callbacks.
type world struct {
	t        *testing.T
	in       Input
	sinks    map[model.SessionID]*fakeSink
	noSpeak  map[[2]uint32]bool // (sender, channel) denied Speak
	noWhisp  map[[2]uint32]bool // (sender, channel) denied Whisper
	groups   map[string]map[model.SessionID]bool
	builder  *Builder
	router   *Router
	nowNanos atomic.Int64
}

func newWorld(t *testing.T, chans ...Channel) *world {
	w := &world{
		t: t, sinks: map[model.SessionID]*fakeSink{},
		noSpeak: map[[2]uint32]bool{}, noWhisp: map[[2]uint32]bool{},
		groups:  map[string]map[model.SessionID]bool{},
		builder: NewBuilder(), router: NewRouter(),
	}
	w.router.now = w.nowNanos.Load
	w.in.Channels = chans
	w.in.CanSpeak = func(s model.SessionID, c model.ChannelID) bool { return !w.noSpeak[[2]uint32{uint32(s), uint32(c)}] }
	w.in.CanWhisper = func(s model.SessionID, c model.ChannelID) bool { return !w.noWhisp[[2]uint32{uint32(s), uint32(c)}] }
	w.in.InGroup = func(m model.SessionID, c model.ChannelID, g string) bool { return w.groups[g][m] }
	return w
}

func (w *world) user(u User) *User {
	s := newSink()
	w.sinks[u.Session] = s
	u.Sink = s
	w.in.Users = append(w.in.Users, u)
	return &w.in.Users[len(w.in.Users)-1]
}

func (w *world) get(s model.SessionID) *User {
	for i := range w.in.Users {
		if w.in.Users[i].Session == s {
			return &w.in.Users[i]
		}
	}
	w.t.Fatalf("no user %d", s)
	return nil
}

// publish rebuilds and publishes. Tests flip the ACL/group callbacks'
// answers between publishes, so each publish is a new PermEpoch, as the
// actor would make it.
func (w *world) publish() {
	w.in.PermEpoch++
	w.router.Publish(w.builder.Build(&w.in))
}

// heard maps each receiving session to the context(s) it got, "+p" when the
// position survived.
func (w *world) heard() map[model.SessionID]string {
	out := map[model.SessionID]string{}
	for id, s := range w.sinks {
		var parts []string
		for _, b := range s.all() {
			v, err := wire.ParseServerVoice(b)
			if err != nil {
				w.t.Fatalf("session %d got an unparsable datagram % x: %v", id, b, err)
			}
			p := ctxName(v.Context)
			if v.HasPos {
				p += "+p"
			}
			parts = append(parts, p)
		}
		if len(parts) > 0 {
			sort.Strings(parts)
			out[id] = fmt.Sprint(parts)
		}
		s.reset()
	}
	return out
}

func ctxName(c uint8) string {
	switch c {
	case wire.ContextNormal:
		return "normal"
	case wire.ContextShout:
		return "shout"
	case wire.ContextWhisper:
		return "whisper"
	case wire.ContextListen:
		return "listen"
	case wire.ContextLoopback:
		return "loopback"
	}
	return fmt.Sprintf("ctx%d", c)
}

type heardMap = map[model.SessionID]string

func one(ctx string) string { return "[" + ctx + "]" }

func (w *world) expect(from model.SessionID, body []byte, wantErr error, want heardMap) {
	w.t.Helper()
	err := w.router.Route(from, body)
	if !errors.Is(err, wantErr) {
		w.t.Fatalf("Route(%d) error = %v, want %v", from, err, wantErr)
	}
	got := w.heard()
	if len(got) != len(want) {
		w.t.Fatalf("Route(%d): heard %v, want %v", from, got, want)
	}
	for k, v := range want {
		if got[k] != v {
			w.t.Fatalf("Route(%d): heard %v, want %v", from, got, want)
		}
	}
	// The diagnostic view must agree with what was delivered.
	if err == nil {
		v, _ := wire.ParseClientVoice(body)
		rs, rerr := w.router.Snapshot().Recipients(from, v.Target)
		if rerr != nil || len(rs) != len(want) {
			w.t.Fatalf("Recipients(%d,%d) = %v, %v; delivered %v", from, v.Target, rs, rerr, got)
		}
		for _, r := range rs {
			p := ctxName(r.Context)
			if r.KeepPosition && v.HasPos {
				p += "+p"
			}
			if want[r.Session] != one(p) {
				w.t.Fatalf("Recipients(%d,%d) has %+v; delivered %v", from, v.Target, r, got)
			}
		}
	}
}

func tree() []Channel {
	// 0 root
	// ├── 1 lobby  (linked to 2; 2 linked to 3: transitive)
	// │   └── 11
	// │       └── 111
	// ├── 2
	// ├── 3
	// └── 4 (isolated)
	return []Channel{
		{ID: 0},
		{ID: 1, Parent: 0, Links: []model.ChannelID{2}},
		{ID: 2, Parent: 0, Links: []model.ChannelID{3}},
		{ID: 3, Parent: 0},
		{ID: 4, Parent: 0},
		{ID: 11, Parent: 1},
		{ID: 111, Parent: 11},
	}
}

func TestRouteNormal(t *testing.T) {
	w := newWorld(t, Channel{ID: 0}, Channel{ID: 1}, Channel{ID: 4})
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.user(User{Session: 3, Channel: 1})
	w.user(User{Session: 4, Channel: 4})
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{2: one("normal"), 3: one("normal")})
	w.expect(4, frame(0, false), nil, heardMap{})

	// The relayed bytes are exact.
	if err := w.router.Route(1, frame(0, false)); err != nil {
		t.Fatal(err)
	}
	got := w.sinks[2].all()[0]
	want := []byte{0x00, wire.ContextNormal, 1, 0x12, 0x34}
	want = append(want, opus20...)
	if !slices.Equal(got, want) {
		t.Fatalf("relay = % x, want % x", got, want)
	}
	w.heard()

	st := w.router.Stats()
	if st.Received != 3 || st.Forwarded != 4 || st.Dropped != 0 {
		t.Fatalf("stats %+v", st)
	}
}

func TestRouteLinks(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.user(User{Session: 3, Channel: 2})
	w.user(User{Session: 4, Channel: 3})
	w.user(User{Session: 5, Channel: 4})
	w.user(User{Session: 6, Channel: 11}) // a child is not a link
	w.user(User{Session: 7, Channel: 4, Listening: []model.ChannelID{3}})
	w.publish()
	// Links are transitive and undirected.
	all := heardMap{2: one("normal"), 3: one("normal"), 4: one("normal"), 7: one("listen")}
	w.expect(1, frame(0, false), nil, all)
	w.expect(4, frame(0, false), nil, heardMap{1: one("normal"), 2: one("normal"), 3: one("normal"), 7: one("listen")})

	// Without Speak in 3, sender 1 reaches neither 3's members nor its listeners.
	w.noSpeak[[2]uint32{1, 3}] = true
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{2: one("normal"), 3: one("normal")})
	// Sender 2 in the same channel still has its own (shared-audience safety).
	w.expect(2, frame(0, false), nil, heardMap{1: one("normal"), 3: one("normal"), 4: one("normal"), 7: one("listen")})

	// Speak in the sender's own channel is not consulted (suppress governs it).
	w.noSpeak[[2]uint32{1, 1}] = true
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{2: one("normal"), 3: one("normal")})
}

func TestRouteListen(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1, Listening: []model.ChannelID{1}})    // member wins
	w.user(User{Session: 3, Channel: 4, Listening: []model.ChannelID{1, 1}}) // dup listen
	w.user(User{Session: 4, Channel: 4, Listening: []model.ChannelID{1, 2}}) // listens to two of the set
	w.user(User{Session: 5, Channel: 4, Listening: []model.ChannelID{1}, SelfDeaf: true})
	w.user(User{Session: 6, Channel: 4, Listening: []model.ChannelID{4}})
	w.user(User{Session: 7, Channel: 3, Listening: []model.ChannelID{1}}) // member of linked beats listen
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{2: one("normal"), 3: one("listen"), 4: one("listen"), 7: one("normal")})
	// A listener's own talk goes to its own channel, not the listened one.
	w.expect(3, frame(0, false), nil, heardMap{4: one("normal"), 6: one("normal")})
}

func TestRouteWhisperUsers(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1, Targets: []VoiceTarget{
		{ID: 1, Entries: []TargetEntry{{Sessions: []model.SessionID{1, 3, 4, 5, 99}}}},
		{ID: 2},  // defined, empty
		{ID: 0},  // ignored
		{ID: 31}, // ignored
	}})
	w.user(User{Session: 2, Channel: 1})
	w.user(User{Session: 3, Channel: 2})
	w.user(User{Session: 4, Channel: 4})
	w.user(User{Session: 5, Channel: 3, Deaf: true})
	w.noWhisp[[2]uint32{1, 4}] = true // 4 sits where 1 may not whisper
	w.publish()
	w.expect(1, frame(1, false), nil, heardMap{3: one("whisper")})
	w.expect(1, frame(2, false), nil, heardMap{})
	w.expect(1, frame(3, false), ErrNoSuchTarget, heardMap{})
	w.expect(2, frame(1, false), ErrNoSuchTarget, heardMap{})
	if st := w.router.Stats(); st.NoSuchTarget != 2 {
		t.Fatalf("stats %+v", st)
	}
}

func TestRouteShout(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 4, Targets: []VoiceTarget{
		{ID: 1, Entries: []TargetEntry{{HasChannel: true, Channel: 1}}},
		{ID: 2, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Links: true}}},
		{ID: 3, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Children: true}}},
		{ID: 4, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Links: true, Children: true, Group: "admin"}}},
		// Shout to 1 and whisper to someone in 1 and to someone elsewhere: shout wins.
		{ID: 5, Entries: []TargetEntry{{Sessions: []model.SessionID{2, 6}}, {HasChannel: true, Channel: 1}}},
		{ID: 6, Entries: []TargetEntry{{HasChannel: true, Channel: 77}}}, // unknown channel
		{ID: 7, Entries: []TargetEntry{{HasChannel: true, Channel: 4}}},  // own channel, sender skipped
	}})
	w.user(User{Session: 2, Channel: 1})
	w.user(User{Session: 3, Channel: 2})
	w.user(User{Session: 4, Channel: 3})
	w.user(User{Session: 5, Channel: 11})
	w.user(User{Session: 6, Channel: 111})
	w.user(User{Session: 7, Channel: 1, SelfDeaf: true})
	w.user(User{Session: 8, Channel: 4, Listening: []model.ChannelID{1}})
	w.user(User{Session: 9, Channel: 4, Listening: []model.ChannelID{11}})
	w.groups["admin"] = map[model.SessionID]bool{2: true, 4: true, 6: true, 9: true}
	w.noWhisp[[2]uint32{1, 3}] = true // no Whisper in channel 3
	w.publish()

	w.expect(1, frame(1, false), nil, heardMap{2: one("shout"), 8: one("listen")})
	w.expect(1, frame(2, false), nil, heardMap{2: one("shout"), 3: one("shout"), 8: one("listen")})
	w.expect(1, frame(3, false), nil, heardMap{2: one("shout"), 5: one("shout"), 6: one("shout"), 8: one("listen"), 9: one("listen")})
	w.expect(1, frame(4, false), nil, heardMap{2: one("shout"), 6: one("shout"), 9: one("listen")})
	w.expect(1, frame(5, false), nil, heardMap{2: one("shout"), 6: one("whisper"), 8: one("listen")})
	w.expect(1, frame(6, false), nil, heardMap{})
	w.expect(1, frame(7, false), nil, heardMap{8: one("shout"), 9: one("shout")})

	// Group filter with no InGroup callback matches nobody.
	w.in.InGroup = nil
	w.publish()
	w.expect(1, frame(4, false), nil, heardMap{})
}

func TestRouteDeafRecipients(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1, Targets: []VoiceTarget{
		{ID: 1, Entries: []TargetEntry{{Sessions: []model.SessionID{2, 3, 4}}}},
		{ID: 2, Entries: []TargetEntry{{HasChannel: true, Channel: 1}}},
	}})
	w.user(User{Session: 2, Channel: 1, Deaf: true})
	w.user(User{Session: 3, Channel: 1, SelfDeaf: true})
	w.user(User{Session: 4, Channel: 1, SelfMute: true}) // muted still hears
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{4: one("normal")})
	w.expect(1, frame(1, false), nil, heardMap{4: one("whisper")})
	w.expect(1, frame(2, false), nil, heardMap{4: one("shout")})
}

func TestRouteSenderCannotTransmit(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(*User)
	}{
		{"mute", func(u *User) { u.Mute = true }},
		{"self-mute", func(u *User) { u.SelfMute = true }},
		{"suppress", func(u *User) { u.Suppress = true }},
		{"deaf", func(u *User) { u.Deaf = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t, tree()...)
			tc.set(w.user(User{Session: 1, Channel: 1, Targets: []VoiceTarget{{ID: 1, Entries: []TargetEntry{{Sessions: []model.SessionID{2}}}}}}))
			w.user(User{Session: 2, Channel: 1})
			w.publish()
			for _, tgt := range []uint8{0, 1, 31} {
				w.expect(1, frame(tgt, false), ErrCannotTransmit, heardMap{})
			}
			if st := w.router.Stats(); st.CannotTransmit != 3 || st.Dropped != 3 {
				t.Fatalf("stats %+v", st)
			}
			// Unmuting takes effect on the next snapshot.
			*w.get(1) = User{Session: 1, Channel: 1, Sink: w.sinks[1]}
			w.publish()
			w.expect(1, frame(0, false), nil, heardMap{2: one("normal")})
		})
	}
}

// TestRouteSelfDeafSenderTalks: self-deafen only stops what you hear; a
// self-deafened sender still reaches its channel, whispers and loopback.
func TestRouteSelfDeafSenderTalks(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1, SelfDeaf: true, Targets: []VoiceTarget{{ID: 1, Entries: []TargetEntry{{Sessions: []model.SessionID{2}}}}}})
	w.user(User{Session: 2, Channel: 1})
	w.publish()
	w.expect(1, frame(0, false), nil, heardMap{2: one("normal")})
	w.expect(1, frame(1, false), nil, heardMap{2: one("whisper")})
	w.expect(1, frame(31, false), nil, heardMap{1: one("loopback")})
	// It still hears nothing itself.
	w.expect(2, frame(0, false), nil, heardMap{})
	if st := w.router.Stats(); st.CannotTransmit != 0 {
		t.Fatalf("stats %+v", st)
	}
}

func TestRouteLoopback(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.publish()
	w.expect(1, frame(31, true), nil, heardMap{1: one("loopback+p")})
	w.expect(1, frame(31, false), nil, heardMap{1: one("loopback")})
}

func TestRoutePositionStripping(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1, PluginContext: "game\x00a"})
	w.user(User{Session: 2, Channel: 1, PluginContext: "game\x00a"})
	w.user(User{Session: 3, Channel: 1, PluginContext: "game\x00a"})
	w.user(User{Session: 4, Channel: 1, PluginContext: "game\x00b"})
	w.user(User{Session: 5, Channel: 1})
	w.user(User{Session: 6, Channel: 1})
	w.user(User{Session: 7, Channel: 4, PluginContext: "game\x00a", Listening: []model.ChannelID{1}})
	w.publish()
	w.expect(1, frame(0, true), nil, heardMap{
		2: one("normal+p"), 3: one("normal+p"), 4: one("normal"), 5: one("normal"), 6: one("normal"), 7: one("listen+p"),
	})
	// No context: nobody keeps it, not even another context-less user.
	w.expect(5, frame(0, true), nil, heardMap{
		1: one("normal"), 2: one("normal"), 3: one("normal"), 4: one("normal"), 6: one("normal"), 7: one("listen"),
	})

	// One buffer per (context, position) variant, shared by its recipients.
	if err := w.router.Route(1, frame(0, true)); err != nil {
		t.Fatal(err)
	}
	p := func(s model.SessionID) uintptr { return w.sinks[s].ptrs[0] }
	if p(2) != p(3) || p(4) != p(5) || p(5) != p(6) {
		t.Fatal("recipients of the same variant got different buffers")
	}
	if p(2) == p(4) || p(2) == p(7) || p(4) == p(7) {
		t.Fatal("different variants shared a buffer")
	}
	w.heard()
}

func TestRouteBandwidth(t *testing.T) {
	w := newWorld(t, tree()...)
	w.in.MaxBandwidth = 8000 // 1000 B/s, 500 B burst
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.publish()
	f := frame(0, false) // 8 bytes + 40 overhead = 48
	cost := len(f) + PacketOverhead
	burst := 500 / cost
	for i := 0; i < burst; i++ {
		w.expect(1, f, nil, heardMap{2: one("normal")})
	}
	w.expect(1, f, ErrBandwidth, heardMap{})

	// A rebuilt snapshot keeps the drained bucket.
	w.publish()
	w.expect(1, f, ErrBandwidth, heardMap{})

	// Refill at the rate: cost bytes take cost ms at 1000 B/s.
	w.nowNanos.Add(int64(cost) * 1e6)
	w.expect(1, f, nil, heardMap{2: one("normal")})
	w.expect(1, f, ErrBandwidth, heardMap{})

	// Other senders have their own bucket.
	w.expect(2, f, nil, heardMap{1: one("normal")})

	// Raising the cap applies to the live bucket; unlimited never drops.
	w.in.MaxBandwidth = 0
	w.publish()
	for i := 0; i < 100; i++ {
		w.expect(1, f, nil, heardMap{2: one("normal")})
	}
	if st := w.router.Stats(); st.Bandwidth != 3 {
		t.Fatalf("stats %+v", st)
	}

	// A departed session's bucket is forgotten; it comes back full.
	w.in.MaxBandwidth = 8000
	w.publish()
	for i := 0; i < burst; i++ {
		w.expect(1, f, nil, heardMap{2: one("normal")})
	}
	w.in.Users = w.in.Users[1:]
	w.publish()
	if w.builder.Bucket(1) != nil {
		t.Fatal("bucket of departed session kept")
	}
	w.in.Users = append(w.in.Users, User{Session: 1, Channel: 1, Sink: w.sinks[1]})
	w.publish()
	w.expect(1, f, nil, heardMap{2: one("normal")})
}

func TestRouteFallback(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	small := w.user(User{Session: 2, Channel: 1}).Sink.(*fakeSink)
	none := w.user(User{Session: 3, Channel: 1}).Sink.(*fakeSink)
	refuses := w.user(User{Session: 4, Channel: 1}).Sink.(*fakeSink)
	broken := w.user(User{Session: 5, Channel: 1}).Sink.(*fakeSink)
	big := w.user(User{Session: 6, Channel: 1}).Sink.(*fakeSink)
	w.user(User{Session: 7, Channel: 1}).Sink = nil // never delivered to
	small.max = 100
	none.max = 0
	refuses.dgErr = fmt.Errorf("quic: %w", ErrDatagramTooLarge)
	broken.dgErr = errors.New("queue full")
	big.max = 1 << 20 // capped at wire.MaxVoiceDatagram anyway
	w.publish()

	// A normal frame: datagram for all but the no-datagram and refusing sinks.
	if err := w.router.Route(1, frame(0, false)); err != nil {
		t.Fatal(err)
	}
	counts := func(s *fakeSink) [2]int { return [2]int{len(s.dgrams), len(s.fallbacks)} }
	for s, want := range map[*fakeSink][2]int{small: {1, 0}, none: {0, 1}, refuses: {0, 1}, broken: {0, 0}, big: {1, 0}} {
		if got := counts(s); got != want {
			t.Fatalf("normal frame: sink (max %d) got %v, want %v", s.max, got, want)
		}
	}
	st := w.router.Stats()
	if st.Forwarded != 4 || st.Fallback != 2 || st.SendErrors != 1 {
		t.Fatalf("stats %+v", st)
	}
	w.heard()

	// A 500 B frame: over small's limit. An 1100 B frame: over the protocol limit.
	for _, size := range []int{500, 1100} {
		v := wire.ClientVoice{Seq: 1, Opus: append([]byte{31 << 3}, make([]byte, size)...)}
		if err := w.router.Route(1, v.AppendTo(nil)); err != nil {
			t.Fatal(err)
		}
		bigWant := [2]int{1, 0}
		if size > wire.MaxVoiceDatagram {
			bigWant = [2]int{0, 1}
		}
		for s, want := range map[*fakeSink][2]int{small: {0, 1}, none: {0, 1}, refuses: {0, 1}, big: bigWant} {
			if got := counts(s); got != want {
				t.Fatalf("%d B frame: sink (max %d) got %v, want %v", size, s.max, got, want)
			}
		}
		w.heard()
	}
}

func TestRouteMalformed(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.publish()
	for _, tc := range []struct {
		name string
		body []byte
		err  error
	}{
		{"empty", nil, wire.ErrShortDatagram},
		{"header only", []byte{0x00}, wire.ErrShortDatagram},
		{"no seq", []byte{0x00, 0x00, 0x01}, wire.ErrShortDatagram},
		{"ping", wire.AppendPing(nil, 1), wire.ErrDatagramType},
		{"type 2", []byte{0x20, 0, 0, 0, 0xf8}, wire.ErrDatagramType},
		{"reserved flag", []byte{0x04, 0, 0, 0, 0xf8}, wire.ErrReservedFlags},
		{"target 32", []byte{0x00, 32, 0, 0, 0xf8}, wire.ErrBadTarget},
		{"short position", []byte{0x02, 0, 0, 0, 1, 2, 3}, wire.ErrShortDatagram},
		{"too large", append([]byte{0x00, 0, 0, 0}, make([]byte, wire.MaxVoiceBody)...), wire.ErrDatagramTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) { w.expect(1, tc.body, tc.err, heardMap{}) })
	}
	if st := w.router.Stats(); st.Malformed != 9 {
		t.Fatalf("stats %+v", st)
	}
	w.expect(42, frame(0, false), ErrUnknownSender, heardMap{})
}

func TestRouteOpusTOC(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 2, Channel: 1})
	w.publish()
	body := func(term bool, opus ...byte) []byte {
		v := wire.ClientVoice{Seq: 9, Terminator: term, Opus: opus}
		return v.AppendTo(nil)
	}
	ok := heardMap{2: one("normal")}
	for _, tc := range []struct {
		name string
		body []byte
		err  error
	}{
		{"CELT 20ms", body(false, 31<<3, 1), nil},
		{"CELT 10ms", body(false, 30<<3, 1), ErrBadOpus},
		{"SILK 20ms", body(false, 9<<3, 1), nil},
		{"hybrid 10ms", body(false, 14<<3, 1), ErrBadOpus},
		{"SILK 10ms", body(false, 8<<3, 1), ErrBadOpus},
		{"terminator, 10ms", body(true, 30<<3), ErrBadOpus},
		{"two 10ms frames", body(false, 30<<3|1, 1, 2), nil},
		{"four 5ms frames", body(false, 29<<3|3, 4), nil},
		{"terminator, empty", body(true), nil},
		{"terminator, 20ms", body(true, 31<<3), nil},
		{"empty, no terminator", body(false), ErrBadOpus},
		{"SILK 40ms", body(false, 10<<3, 1), ErrBadOpus},
		{"SILK 60ms", body(false, 11<<3, 1), ErrBadOpus},
		{"CELT 2.5ms", body(false, 28<<3, 1), ErrBadOpus},
		{"two 20ms frames", body(false, 31<<3|1, 1, 2), ErrBadOpus},
		{"code 3 zero count", body(false, 31<<3|3, 0), ErrBadOpus},
		{"terminator, 40ms", body(true, 10<<3), ErrBadOpus},
		{"20ms at the size cap", body(false, append([]byte{31 << 3}, make([]byte, opus.MaxPacketBytes-1)...)...), nil},
		{"20ms over the size cap", body(false, append([]byte{31 << 3}, make([]byte, opus.MaxPacketBytes)...)...), ErrBadOpus},
		{"20ms near MaxVoiceBody", body(false, append([]byte{31 << 3}, make([]byte, wire.MaxVoiceBody-6)...)...), ErrBadOpus},
	} {
		t.Run(tc.name, func(t *testing.T) {
			want := ok
			if tc.err != nil {
				want = heardMap{}
			}
			w.expect(1, tc.body, tc.err, want)
		})
	}
}

// TestRelayFitsFallbackBody: the largest c->s frame the router accepts
// (position + MaxPacketBytes of Opus) relays to an s->c body no larger than
// wire.MaxVoiceBody, whatever the sender id, so a client's fallback reader
// never sees an oversize body.
func TestRelayFitsFallbackBody(t *testing.T) {
	v := wire.ClientVoice{Target: 1, HasPos: true, Opus: make([]byte, opus.MaxPacketBytes)}
	v.Opus[0] = 31 << 3
	if d, err := opus.Duration(v.Opus); err != nil || d != FrameDuration {
		t.Fatalf("Duration = %v, %v", d, err)
	}
	out := wire.AppendRelay(nil, &v, wire.ContextWhisper, math.MaxUint32, true)
	if len(out) > MaxRelayBody || MaxRelayBody > wire.MaxVoiceBody {
		t.Fatalf("relay of the largest accepted frame is %d bytes; MaxRelayBody %d, MaxVoiceBody %d",
			len(out), MaxRelayBody, wire.MaxVoiceBody)
	}
}

func TestRouteSparseSessionIDs(t *testing.T) {
	w := newWorld(t, tree()...)
	w.user(User{Session: 1, Channel: 1})
	w.user(User{Session: 3_000_000_000, Channel: 1})
	w.in.Users = append(w.in.Users, User{Session: 1, Channel: 4}) // duplicate session: first wins
	w.publish()
	if s := w.router.Snapshot(); s.sparse == nil || s.Len() != 2 {
		t.Fatalf("expected the sparse index for 2 sessions, got dense=%d len=%d", len(s.dense), s.Len())
	}
	w.expect(3_000_000_000, frame(0, false), nil, heardMap{1: one("normal")})
	w.expect(1, frame(0, false), nil, heardMap{3_000_000_000: one("normal")})
	w.expect(2, frame(0, false), ErrUnknownSender, heardMap{})
}

func TestEmptyRouter(t *testing.T) {
	r := NewRouter()
	if err := r.Route(1, frame(0, false)); !errors.Is(err, ErrUnknownSender) {
		t.Fatalf("got %v", err)
	}
	if _, err := r.Snapshot().Recipients(1, 0); !errors.Is(err, ErrUnknownSender) {
		t.Fatalf("got %v", err)
	}
}

// TestRouteConcurrentPublish routes from many goroutines while the actor
// rebuilds and publishes snapshots that move users around (run with -race).
func TestRouteConcurrentPublish(t *testing.T) {
	w := newWorld(t, tree()...)
	w.in.MaxBandwidth = 1 << 30
	const n = 16
	for i := 1; i <= n; i++ {
		w.user(User{Session: model.SessionID(i), Channel: 1, PluginContext: "g",
			Targets: []VoiceTarget{{ID: 1, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Children: true}}}}})
	}
	w.publish()

	var stop atomic.Bool
	var wg sync.WaitGroup
	for g := 1; g <= 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			bodies := [][]byte{frame(0, true), frame(1, false), frame(31, true)}
			for i := 0; !stop.Load(); i++ {
				err := w.router.Route(model.SessionID(g), bodies[i%len(bodies)])
				if err != nil && !errors.Is(err, ErrCannotTransmit) && !errors.Is(err, ErrBandwidth) {
					t.Error(err)
					return
				}
			}
		}()
	}
	chans := []model.ChannelID{1, 2, 3, 4, 11}
	for round := 0; round < 300; round++ {
		for i := range w.in.Users {
			u := &w.in.Users[i]
			u.Channel = chans[(round+i)%len(chans)]
			u.SelfMute = (round+i)%7 == 0
			u.SelfDeaf = (round+i)%11 == 0
			u.Listening = []model.ChannelID{chans[(round*3+i)%len(chans)]}
		}
		w.in.Version = uint64(round)
		w.publish()
	}
	stop.Store(true)
	wg.Wait()
	var total int64
	for _, s := range w.sinks {
		total += s.count.Load()
	}
	if st := w.router.Stats(); st.Received == 0 || uint64(total) != st.Forwarded {
		t.Fatalf("stats %+v, sinks saw %d", st, total)
	}
}

// discard is a sink that does nothing (for benchmarks and alloc checks).
type discard struct{ max int }

func (d *discard) SendDatagram([]byte) error { return nil }
func (d *discard) SendFallback([]byte) error { return nil }
func (d *discard) MaxDatagramSize() int      { return d.max }

func benchRouter(n int, contexts bool, maxBandwidth uint32) *Router {
	in := &Input{Channels: tree(), MaxBandwidth: maxBandwidth}
	for i := 1; i <= n; i++ {
		u := User{Session: model.SessionID(i), Channel: 1, Sink: &discard{max: 1200}}
		if contexts && i%2 == 0 {
			u.PluginContext = "game"
		}
		if i%5 == 0 {
			u.Channel = 2 // linked
		}
		if i%7 == 0 {
			u.Channel, u.Listening = 4, []model.ChannelID{1}
		}
		in.Users = append(in.Users, u)
	}
	in.Users[0].PluginContext = "game"
	in.Users[0].Targets = []VoiceTarget{{ID: 1, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Links: true}}}}
	r := NewRouter()
	r.Publish(NewBuilder().Build(in))
	return r
}

func TestRouteZeroAllocs(t *testing.T) {
	if raceEnabled {
		t.Skip("sync.Pool deliberately drops items under the race detector")
	}
	r := benchRouter(50, true, 0)
	for _, body := range [][]byte{frame(0, true), frame(1, false), frame(31, true)} {
		if a := testing.AllocsPerRun(1000, func() { _ = r.Route(1, body) }); a != 0 {
			t.Fatalf("Route allocates %v times per call (target %d)", a, body[1])
		}
	}
}

func BenchmarkRoute(b *testing.B) {
	for _, n := range []int{2, 10, 50, 200} {
		for _, pos := range []bool{false, true} {
			b.Run(fmt.Sprintf("recipients=%d/pos=%v", n-1, pos), func(b *testing.B) {
				// Unlimited bandwidth so b.N frames are never dropped; the
				// bucket's own cost is BenchmarkRouteParallel's.
				r := benchRouter(n, pos, 0)
				body := frame(0, pos)
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					if err := r.Route(1, body); err != nil {
						b.Fatal(err)
					}
				}
				b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(n-1), "ns/recipient")
			})
		}
	}
}

func BenchmarkRouteParallel(b *testing.B) {
	r := benchRouter(50, true, 1<<31)
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		body := frame(0, true)
		for pb.Next() {
			_ = r.Route(model.SessionID(2+fastrand()%40), body)
		}
	})
}

var seed atomic.Uint32

func fastrand() uint32 { return seed.Add(2654435761) >> 8 }

func BenchmarkBuild(b *testing.B) {
	for _, n := range []int{100, 1000} {
		b.Run(fmt.Sprintf("users=%d", n), func(b *testing.B) {
			in := &Input{Channels: tree(), MaxBandwidth: 72000}
			chans := []model.ChannelID{1, 2, 3, 4, 11, 111}
			for i := 1; i <= n; i++ {
				in.Users = append(in.Users, User{Session: model.SessionID(i), Channel: chans[i%len(chans)], Sink: &discard{},
					Targets: []VoiceTarget{{ID: 1, Entries: []TargetEntry{{HasChannel: true, Channel: 1, Children: true}}}}})
			}
			bl := NewBuilder()
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				bl.Build(in)
			}
		})
	}
}
