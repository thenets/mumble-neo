package video

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/vp9"
)

// camLayers: a webcam's simulcast, 1280x720 at 1.2 Mbit/s and 640x360 at
// 400 kbit/s, both L1T3.
func camLayers() []Layer {
	return []Layer{
		{Config: vp9.Config{Width: 1280, Height: 720, TemporalLayers: 3}, Bitrate: 1_200_000},
		{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 3}, Bitrate: 400_000},
	}
}

// camLayersTC is camLayers with a transcoded 320x180 layer.
func camLayersTC() []Layer {
	return append(camLayers(), Layer{Config: vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}, Bitrate: 150_000, Transcoded: true})
}

// testShare is a share of kind at 30 fps on a relay of its own (with a
// transcoder factory that is never called, so a listed transcoded layer
// stays).
func testShare(t *testing.T, kind Kind, layers []Layer) (*share, *[]ask) {
	t.Helper()
	asks := &[]ask{}
	r := NewRelay(Options{Logger: quietLogger(), Transcode: (&fakeFactory{}).start})
	r.SetHooks(Hooks{Keyframe: func(id uint32, l int) { *asks = append(*asks, ask{id, l}) }})
	s := newShare(r, 9, 1, layers, 4_000_000, 0, 1<<20)
	s.setKind(kind, 30)
	return s, asks
}

// rung is a forwarder's (layer, highest temporal layer) as the ladder sees
// it: the target and the temporal layer it forwards there.
type rung struct{ layer, t int }

func (f *forwarder) rung() rung {
	if f.target == f.layer {
		return rung{f.layer, f.maxT}
	}
	return rung{f.target, f.targetT}
}

// settle makes the forwarder's pending switch happen (the target layer's
// keyframe arrived).
func (f *forwarder) settle() {
	if f.target != f.layer {
		f.layer = f.target
		f.maxT = f.clampT(f.layer, f.targetT)
		f.targetT = f.maxT
	}
}

// ladderDown walks f down by forced steps from its current rung and
// returns the rungs visited.
func ladderDown(f *forwarder) []rung {
	now := time.Now()
	out := []rung{f.rung()}
	for range 10 {
		before := f.rung()
		f.down(now, true)
		f.settle()
		if f.rung() == before {
			break
		}
		out = append(out, f.rung())
	}
	return out
}

func onTop(f *forwarder) {
	f.layer, f.target, f.maxT, f.targetT, f.dropping, f.inOK = 0, 0, 2, 2, false, true
}

// TestCameraLadder: a camera drops temporal layers only while its frame
// rate stays at least CameraMinFPS, then goes to the smaller layer at its
// full rate; below that only on the smallest layer. A screen share keeps
// the plain ladder.
func TestCameraLadder(t *testing.T) {
	sh, _ := testShare(t, KindCamera, camLayers())
	f := newForwarder(sh, 2, newFakeSink(), 1<<20, nil, Cap{})
	onTop(f)
	got := ladderDown(f)
	want := []rung{{0, 2}, {0, 1}, {1, 0}, {1, 0}}
	// From (0,1) the step targets layer 1 at the temporal layer the
	// (unknown) estimate fits cautiously: 0; it then only has 0 to drop to.
	if len(got) < 3 || got[0] != want[0] || got[1] != want[1] || got[2].layer != 1 {
		t.Fatalf("camera ladder %v", got)
	}
	// With an estimate that fits layer 1 whole, the switch keeps 30 fps.
	f = newForwarder(sh, 2, newFakeSink(), 1<<20, nil, Cap{})
	onTop(f)
	f.est.est, f.est.samples, f.est.at = 700_000, 1, time.Now()
	got = ladderDown(f)
	if want := []rung{{0, 2}, {0, 1}, {1, 2}, {1, 1}, {1, 0}}; !equalRungs(got, want) {
		t.Fatalf("camera ladder with a 700k estimate %v, want %v", got, want)
	}

	sh, _ = testShare(t, KindScreen, camLayers())
	f = newForwarder(sh, 2, newFakeSink(), 1<<20, nil, Cap{})
	onTop(f)
	f.est.est, f.est.samples, f.est.at = 700_000, 1, time.Now()
	got = ladderDown(f)
	if want := []rung{{0, 2}, {0, 1}, {0, 0}, {1, 2}, {1, 1}, {1, 0}}; !equalRungs(got, want) {
		t.Fatalf("screen ladder %v, want %v", got, want)
	}

	// With a transcoded layer the camera keeps 30 fps on layer 1 too down
	// to its floor (15 fps), then goes to the transcoded layer.
	sh, _ = testShare(t, KindCamera, camLayersTC())
	f = newForwarder(sh, 2, newFakeSink(), 1<<20, nil, Cap{})
	onTop(f)
	f.est.est, f.est.samples, f.est.at = 700_000, 1, time.Now()
	got = ladderDown(f)
	if want := []rung{{0, 2}, {0, 1}, {1, 2}, {1, 1}, {2, 0}}; !equalRungs(got, want) {
		t.Fatalf("camera ladder with a transcoded layer %v, want %v", got, want)
	}
}

func equalRungs(a, b []rung) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// TestApplyCap: the cap removes the top of the ladder, whatever layers the
// sender offers, the transcoded one included.
func TestApplyCap(t *testing.T) {
	sh, _ := testShare(t, KindCamera, camLayersTC())
	for _, tc := range []struct {
		name  string
		cap   Cap
		layer int
		ceil  []int
	}{
		{"none", Cap{}, 0, []int{2, 2, 0}},
		{"360p", Cap{MaxShortSide: 360}, 1, []int{2, 2, 0}},
		{"180p", Cap{MaxShortSide: 180}, 2, []int{2, 2, 0}},
		{"below every layer", Cap{MaxShortSide: 100}, 2, []int{2, 2, 0}},
		{"15 fps", Cap{MaxFPS: 15}, 0, []int{1, 1, 0}},
		{"8 fps", Cap{MaxFPS: 8}, 0, []int{0, 0, 0}},
		{"1 fps", Cap{MaxFPS: 1}, 0, []int{0, 0, 0}},
		// Layer 0 at T0 needs 600k: out. Layer 1: T1 280k in, T2 400k out.
		{"300 kbit/s", Cap{MaxBitrate: 300_000}, 1, []int{0, 1, 0}},
		{"low", Cap{MaxShortSide: 360, MaxFPS: 15, MaxBitrate: 500_000}, 1, []int{0, 1, 0}},
	} {
		f := newForwarder(sh, 2, newFakeSink(), 1<<20, nil, tc.cap)
		if f.capLayer != tc.layer || !equalInts(f.ceilT, tc.ceil) {
			t.Errorf("%s: cap layer %d, ceilings %v; want %d, %v", tc.name, f.capLayer, f.ceilT, tc.layer, tc.ceil)
		}
		// A new viewer starts within the cap.
		if f.target < tc.layer || f.targetT > f.ceilT[f.target] {
			t.Errorf("%s: starts at layer %d T%d", tc.name, f.target, f.targetT)
		}
	}
}

func equalInts(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// TestSetCap: lowering the cap while watching takes the viewer down at once
// (temporal layers) or at the allowed layer's next keyframe (asked for);
// raising it lets the adaptation climb again, never past it.
func TestSetCap(t *testing.T) {
	sh, asks := testShare(t, KindCamera, camLayers())
	f := newForwarder(sh, 2, newFakeSink(), 1<<20, nil, Cap{})
	onTop(f)
	f.setCap(Cap{MaxFPS: 15})
	if f.layer != 0 || f.maxT != 1 || f.target != 0 || f.targetT != 1 {
		t.Fatalf("15 fps cap: layer %d T%d target %d T%d", f.layer, f.maxT, f.target, f.targetT)
	}
	f.setCap(Cap{MaxShortSide: 360})
	if f.target != 1 || len(*asks) != 1 || (*asks)[0] != (ask{9, 1}) {
		t.Fatalf("360p cap: target %d, asks %v", f.target, *asks)
	}
	// The temporal layers of layer 0 are no longer capped: the viewer
	// keeps watching it whole until layer 1's keyframe.
	if f.layer != 0 {
		t.Fatalf("switched before the keyframe: layer %d", f.layer)
	}
	f.settle()

	// Up steps stop at the cap.
	now := time.Now()
	f.started, f.upWait = now.Add(-time.Minute), time.Second
	for range 5 {
		f.up(now, 0b11)
		f.settle()
		now = now.Add(time.Minute)
	}
	if f.layer != 1 || f.maxT != 2 {
		t.Fatalf("under a 360p cap: layer %d T%d", f.layer, f.maxT)
	}
	f.setCap(Cap{})
	f.up(now, 0b11)
	if f.target != 0 {
		t.Fatalf("cap lifted: target %d", f.target)
	}
}

// TestLinkSharedByViewer: the forwarders of one viewer step up one at a
// time (Tuning.UpLinkGap apart), and a down step of one restarts the calm
// period of the others.
func TestLinkSharedByViewer(t *testing.T) {
	sh1, _ := testShare(t, KindCamera, camLayers())
	sh2, _ := testShare(t, KindCamera, camLayers())
	lk := &link{}
	a := newForwarder(sh1, 2, newFakeSink(), 1<<20, lk, Cap{})
	b := newForwarder(sh2, 2, newFakeSink(), 1<<20, lk, Cap{})
	lk.setMembers([]*forwarder{a, b})
	now := time.Now()
	for _, f := range []*forwarder{a, b} {
		f.layer, f.target, f.maxT, f.targetT, f.dropping, f.inOK = 1, 1, 0, 0, false, true
		f.started = now.Add(-time.Minute)
	}
	a.up(now, 0b11)
	b.up(now, 0b11)
	if a.maxT != 1 || b.maxT != 0 {
		t.Fatalf("both stepped up at once: %d %d", a.maxT, b.maxT)
	}
	now = now.Add(a.tun.UpLinkGap)
	b.up(now, 0b11)
	if b.maxT != 1 {
		t.Fatalf("second forwarder did not step up after the gap: %d", b.maxT)
	}
	// a steps down: b waits a whole calm period from then.
	now = now.Add(time.Minute)
	a.down(now, true)
	b.up(now.Add(time.Second), 0b11)
	if b.maxT != 1 {
		t.Fatalf("stepped up right after the other's down step: %d", b.maxT)
	}
	b.up(now.Add(b.upWait+time.Millisecond), 0b11)
	if b.maxT != 2 {
		t.Fatalf("no up step after the calm period: %d", b.maxT)
	}
}

// TestLinkQueueBound: the bytes all of a viewer's forwarders hold are
// bounded by twice the largest single bound.
func TestLinkQueueBound(t *testing.T) {
	sh1, _ := testShare(t, KindCamera, camLayers())
	lk := &link{}
	fs := make([]*forwarder, 3)
	for i := range fs {
		fs[i] = newForwarder(sh1, 2, newFakeSink(), 1000, lk, Cap{})
	}
	lk.setMembers(fs)
	fs[0].qbytes.Store(900)
	fs[1].qbytes.Store(900)
	if lk.over(100) || !lk.over(300) {
		t.Fatalf("bound 2000 with 1800 queued: over(100)=%v over(300)=%v", lk.over(100), lk.over(300))
	}
	var none *link
	if none.over(1 << 30) {
		t.Fatal("a nil link has a bound")
	}
}

// TestPublishCapChange: a viewer's new Cap reaches its forwarder without a
// new one (the subscription is not restarted).
func TestPublishCapChange(t *testing.T) {
	r, asks := testRelay(t, 1<<20)
	v := newFakeSink()
	in := func(c Cap) *Input {
		return &Input{Camera: Limits{MaxBitrate: 2_000_000, MaxFrameBytes: 1 << 20}, Shares: []Share{{
			ID: 7, Sender: 1, Kind: KindCamera, Framerate: 30, Layers: camLayers(),
			Viewers: []Viewer{{Session: 2, Sink: v, Cap: c}},
		}}}
	}
	r.Publish(in(Cap{}))
	f := r.fwd[fwdKey{7, 2}]
	if f == nil || f.sh.kind != KindCamera || r.snap.Load().bySender[senderKey{1, KindCamera}] == nil {
		t.Fatal("camera not published")
	}
	f.mu.Lock()
	onTop(f)
	f.mu.Unlock()
	r.Publish(in(Cap{MaxShortSide: 360}))
	if r.fwd[fwdKey{7, 2}] != f {
		t.Fatal("a cap change made a new forwarder")
	}
	if st, _ := r.ViewerState(7, 2); st.Target != 1 {
		t.Fatalf("after a 360p cap: %+v", st)
	}
	if a := asks(); len(a) == 0 || a[len(a)-1] != (ask{7, 1}) {
		t.Fatalf("no keyframe asked of layer 1: %v", a)
	}
	// A camera has no share audio route.
	if err := r.RouteShareAudio(1, []byte{0x20, 0, 1, 1}); err == nil {
		t.Fatal("share audio routed for a camera")
	}
}

// newCamWorld is newSimWorld for a camera.
func newCamWorld(t *testing.T, layers []Layer, viewers map[model.SessionID]*fakeSink) *simWorld {
	r := NewRelay(Options{Logger: quietLogger()})
	src := newSim(t, r, 7, layers, 5*time.Second, 2*time.Second)
	r.SetHooks(Hooks{Keyframe: src.hook})
	s := Share{ID: 7, Sender: 1, Kind: KindCamera, Framerate: 30, Layers: layers}
	for id := model.SessionID(2); id < 10; id++ {
		if k, ok := viewers[id]; ok {
			s.Viewers = append(s.Viewers, Viewer{Session: id, Sink: k})
		}
	}
	in := &Input{Camera: Limits{MaxBitrate: 2_000_000, MaxFrameBytes: 1 << 20}, Shares: []Share{s}}
	r.Publish(in)
	return &simWorld{r: r, src: src, in: in}
}

// TestCameraSlowViewerKeepsFrameRate: a 700 kbit/s viewer of a camera ends
// on the small layer at 30 fps, not on the large one at 7.5 fps (which a
// screen share would pick: 600 kbit/s fits).
func TestCameraSlowViewerKeepsFrameRate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slow := newFakeSink()
		slow.setRate(700_000)
		w := newCamWorld(t, camLayers(), map[model.SessionID]*fakeSink{2: slow})
		defer w.close()
		w.src.run(60 * time.Second)
		st := w.state(t, 2)
		if st.Layer != 1 || st.MaxTemporal != 2 {
			t.Fatalf("700 kbit/s camera viewer: %+v", st)
		}
		if s := w.r.KindStats(KindCamera); s.Frames != 0 || s.Forwarded == 0 {
			// Frames counts ServeUp's; the sim relays directly.
			t.Fatalf("camera counters %+v", s)
		}
		if s := w.r.Stats(); s.Forwarded != 0 {
			t.Fatalf("screen counters moved: %+v", s)
		}
		for _, s := range slow.all() {
			if s.kind != KindCamera {
				t.Fatal("camera video on a screen share stream")
			}
		}
	})
}

// TestCameraGridSharesTheLink: one viewer watching four cameras over one
// 2.4 Mbit/s link settles (no congestion resets once settled) with what it
// receives within the link, its subscriptions not probing over each other.
func TestCameraGridSharesTheLink(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := newFakeSink()
		v.setWindow(2_400_000, 32<<10)
		r := NewRelay(Options{Logger: quietLogger()})
		var srcs []*simSource
		in := &Input{Camera: Limits{MaxBitrate: 2_000_000, MaxFrameBytes: 1 << 20}}
		for id := uint32(1); id <= 4; id++ {
			src := newSim(t, r, id, camLayers(), 5*time.Second, 2*time.Second)
			srcs = append(srcs, src)
			in.Shares = append(in.Shares, Share{ID: id, Sender: model.SessionID(10 + id), Kind: KindCamera, Framerate: 30,
				Layers: camLayers(), Viewers: []Viewer{{Session: 2, Sink: v}}})
		}
		r.SetHooks(Hooks{Keyframe: func(id uint32, l int) { srcs[id-1].hook(id, l) }})
		r.Publish(in)
		defer r.Publish(&Input{})
		run := func(d time.Duration) {
			for t := time.Duration(0); t < d; t += frameDT {
				for _, s := range srcs {
					s.tick()
				}
				time.Sleep(frameDT)
			}
		}
		run(90 * time.Second)
		before := r.KindStats(KindCamera)
		got := received(t, v)
		run(30 * time.Second)
		after := r.KindStats(KindCamera)
		rate := float64(received(t, v)-got) * 8 / 30
		var need float64
		for id := uint32(1); id <= 4; id++ {
			st, _ := r.ViewerState(id, 2)
			need += float64(camLayers()[st.Layer].Bitrate) * temporalShare[3][st.MaxTemporal]
			t.Logf("camera %d: %+v", id, st)
		}
		t.Logf("grid settled: %.0f bit/s received, %.0f bit/s of rungs, stats %+v", rate, need, after)
		if after.Congested != before.Congested {
			t.Fatalf("congestion resets while settled: %d -> %d", before.Congested, after.Congested)
		}
		if rate > 2_400_000 || rate < 600_000 {
			t.Fatalf("grid viewer received %.0f bit/s over a 2.4 Mbit/s link", rate)
		}
	})
}
