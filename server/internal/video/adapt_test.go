package video

import (
	"fmt"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The adaptation tests run inside a synctest bubble: the relay's clock,
// the fake streams' write times and the simulated sharer all use virtual
// time, so a minute of a share runs in a moment and the outcome does not
// depend on the machine's load.

const frameDT = time.Second / 30

// simSource plays a sharer: every layer at 30 fps, L1T3 temporal pattern
// (T 0,2,1,2), periodic keyframes, and a keyframe of a layer on the next
// frame after the relay asked for one.
type simSource struct {
	r      *Relay
	id     uint32
	layers []Layer
	key    []time.Duration // keyframe period per client layer

	mu     sync.Mutex
	want   uint8
	asks   []int
	gop    []uint32
	n      []int
	since  []time.Duration
	paused []bool
}

func newSim(t *testing.T, r *Relay, id uint32, layers []Layer, key ...time.Duration) *simSource {
	s := &simSource{r: r, id: id, layers: layers, key: key}
	nc := 0
	for _, l := range layers {
		if !l.Transcoded {
			nc++
		}
	}
	s.asks, s.gop, s.n, s.since, s.paused = make([]int, nc), make([]uint32, nc), make([]int, nc), make([]time.Duration, nc), make([]bool, nc)
	return s
}

func (s *simSource) hook(share uint32, layer int) {
	if share != s.id {
		return
	}
	s.mu.Lock()
	s.want |= bit(layer)
	s.asks[layer]++
	s.mu.Unlock()
}

func (s *simSource) setPaused(layer int, p bool) {
	s.mu.Lock()
	s.paused[layer] = p
	s.mu.Unlock()
}

func (s *simSource) askCount(layer int) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.asks[layer]
}

// frameSize is the size of a frame of layer l with temporal id tid.
func frameSize(l *Layer, tid uint8, key bool) int {
	per4 := float64(l.Bitrate) / 8 * 4 / 30 // bytes per 4 frames
	if key {
		return int(per4 / 4 * 8)
	}
	if topTemporal(l) == 0 {
		return int(per4 / 4)
	}
	switch tid {
	case 0:
		return int(per4 * 0.5)
	case 1:
		return int(per4 * 0.2)
	}
	return int(per4 * 0.15)
}

var tPattern = [4]uint8{0, 2, 1, 2}

// tick sends one frame of every client layer that is not paused.
func (s *simSource) tick() {
	type out struct {
		layer int
		gop   uint32
		f     wire.VideoFrame
	}
	var outs []out
	s.mu.Lock()
	for l := range s.gop {
		if s.paused[l] {
			continue
		}
		key := s.gop[l] == 0 || s.want&bit(l) != 0 || s.since[l] >= s.key[l]
		if key {
			s.gop[l]++
			s.n[l], s.since[l] = 0, 0
			s.want &^= bit(l)
		}
		var tid uint8
		if !key && topTemporal(&s.layers[l]) > 0 {
			tid = tPattern[s.n[l]%4]
			if topTemporal(&s.layers[l]) == 1 && tid == 2 {
				tid = 1
			}
		}
		outs = append(outs, out{l, s.gop[l], wire.VideoFrame{Keyframe: key, Temporal: tid,
			TS: uint32(s.since[l] / time.Microsecond), Data: make([]byte, frameSize(&s.layers[l], tid, key))}})
		s.n[l]++
		s.since[l] += frameDT
	}
	s.mu.Unlock()
	e := s.r.snap.Load().byID[s.id]
	if e == nil {
		return
	}
	for _, o := range outs {
		e.live.relay(e.fwd, o.layer, o.gop, o.f)
	}
}

func (s *simSource) run(d time.Duration) {
	for t := time.Duration(0); t < d; t += frameDT {
		s.tick()
		time.Sleep(frameDT)
	}
}

// twoLayers: 1920x1080 at 3 Mbit/s and 1280x720 at 1 Mbit/s, L1T3.
func twoLayers() []Layer {
	return []Layer{
		{Config: vp9.Config{Width: 1920, Height: 1080, TemporalLayers: 3}, Bitrate: 3_000_000},
		{Config: vp9.Config{Width: 1280, Height: 720, TemporalLayers: 3}, Bitrate: 1_000_000},
	}
}

type simWorld struct {
	r   *Relay
	src *simSource
	in  *Input
}

func newSimWorld(t *testing.T, opts Options, layers []Layer, viewers map[model.SessionID]*fakeSink) *simWorld {
	opts.Logger = quietLogger()
	r := NewRelay(opts)
	src := newSim(t, r, 7, layers, 5*time.Second, 2*time.Second)
	r.SetHooks(Hooks{Keyframe: src.hook})
	s := Share{ID: 7, Sender: 1, Layers: layers}
	for id := model.SessionID(2); id < 10; id++ {
		if k, ok := viewers[id]; ok {
			s.Viewers = append(s.Viewers, Viewer{Session: id, Sink: k})
		}
	}
	in := &Input{MaxBitrate: 4_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{s}}
	r.Publish(in)
	return &simWorld{r: r, src: src, in: in}
}

func (w *simWorld) close() { w.r.Publish(&Input{}) }

func (w *simWorld) state(t *testing.T, v model.SessionID) ViewerState {
	t.Helper()
	st, ok := w.r.ViewerState(7, v)
	if !ok {
		t.Fatalf("viewer %d not watching", v)
	}
	return st
}

// checkStreams verifies a viewer's streams: gop increases on every stream
// whatever the layer, each starts with a keyframe of its layer, and T stays
// within the share's temporal layers. It returns the layers in order.
func checkStreams(t *testing.T, k *fakeSink, layers []Layer) []int {
	t.Helper()
	var last uint32
	var out []int
	for i, s := range k.all() {
		h, fs := s.parse(t)
		if len(fs) == 0 {
			continue
		}
		if h.GOP <= last {
			t.Fatalf("stream %d: gop %d after %d", i, h.GOP, last)
		}
		last = h.GOP
		if int(h.Layer) >= len(layers) || !fs[0].Keyframe {
			t.Fatalf("stream %d: layer %d, first frame K=%v", i, h.Layer, fs[0].Keyframe)
		}
		for _, f := range fs[1:] {
			if f.Keyframe || int(f.Temporal) > topTemporal(&layers[h.Layer]) {
				t.Fatalf("stream %d: frame K=%v T=%d", i, f.Keyframe, f.Temporal)
			}
		}
		out = append(out, int(h.Layer))
	}
	return out
}

// bytesSince counts the VP9 bytes a viewer received on streams opened at
// index from on.
func received(t *testing.T, k *fakeSink) int {
	n := 0
	for _, s := range k.all() {
		_, fs := s.parse(t)
		for _, f := range fs {
			n += len(f.Data)
		}
	}
	return n
}

func TestAdaptFastViewerReachesTop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fast := newFakeSink()
		w := newSimWorld(t, Options{}, twoLayers(), map[model.SessionID]*fakeSink{2: fast})
		defer w.close()
		w.src.run(2 * time.Second)
		// A new viewer starts on the smallest layer.
		if st := w.state(t, 2); st.Layer != 1 {
			t.Fatalf("start: %+v", st)
		}
		w.src.run(30 * time.Second)
		st := w.state(t, 2)
		if st.Layer != 0 || st.Target != 0 || st.MaxTemporal != 2 {
			t.Fatalf("fast viewer: %+v", st)
		}
		down := w.r.Stats().StepsDown
		w.src.run(30 * time.Second)
		if st := w.state(t, 2); st.Layer != 0 || st.MaxTemporal != 2 {
			t.Fatalf("fast viewer later: %+v", st)
		}
		if s := w.r.Stats(); s.StepsDown != down || s.Congested != 0 {
			t.Fatalf("fast viewer stepped down: %+v", s)
		}
		layers := checkStreams(t, fast, twoLayers())
		if layers[0] != 1 || layers[len(layers)-1] != 0 {
			t.Fatalf("layers %v", layers)
		}
	})
}

func TestAdaptSlowViewerSettles(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fast, slow := newFakeSink(), newFakeSink()
		slow.setRate(2_000_000)
		w := newSimWorld(t, Options{}, twoLayers(), map[model.SessionID]*fakeSink{2: fast, 3: slow})
		defer w.close()
		w.src.run(60 * time.Second)
		st := w.state(t, 3)
		if st.Layer == 0 && st.MaxTemporal == 2 {
			t.Fatalf("2 Mbit/s viewer on the full top layer: %+v", st)
		}
		if st.Estimate < 1.5e6 || st.Estimate > 2.5e6 {
			t.Fatalf("estimate %v for a 2 Mbit/s viewer", st.Estimate)
		}
		// Settled: no more resets or layer switches, and video keeps
		// flowing near the link's rate.
		before := w.r.Stats()
		nStreams := len(slow.all())
		got := received(t, slow)
		w.src.run(30 * time.Second)
		after := w.r.Stats()
		if after.Congested != before.Congested {
			t.Fatalf("congestion resets while settled: %d -> %d", before.Congested, after.Congested)
		}
		rate := float64(received(t, slow)-got) * 8 / 30
		if rate < 800_000 || rate > 2_000_000 {
			t.Fatalf("slow viewer received %.0f bit/s", rate)
		}
		for _, l := range checkStreams(t, slow, twoLayers())[nStreams:] {
			if l != st.Layer {
				t.Fatalf("layer changed while settled (%+v, streams %v)", st, checkStreams(t, slow, twoLayers()))
			}
		}
		// The fast viewer was not dragged down.
		if st := w.state(t, 2); st.Layer != 0 || st.MaxTemporal != 2 {
			t.Fatalf("fast viewer: %+v", st)
		}
		t.Logf("slow viewer settled at %+v, %.0f bit/s", st, rate)
	})
}

func TestAdaptRecovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := newFakeSink()
		v.setRate(700_000)
		w := newSimWorld(t, Options{}, twoLayers(), map[model.SessionID]*fakeSink{2: v})
		defer w.close()
		w.src.run(40 * time.Second)
		if st := w.state(t, 2); st.Layer != 1 || st.MaxTemporal == 2 {
			t.Fatalf("700 kbit/s viewer: %+v", st)
		}
		v.setRate(0)
		w.src.run(120 * time.Second)
		if st := w.state(t, 2); st.Layer != 0 || st.MaxTemporal != 2 {
			t.Fatalf("recovered viewer: %+v", st)
		}
		checkStreams(t, v, twoLayers())
	})
}

// TestAdaptNoResetLoop: a viewer far below even the smallest layer's full
// rate, without a transcoded layer, ends on the lowest rung and stays
// there: few congestion resets, few keyframe requests, frames flowing.
func TestAdaptNoResetLoop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := newFakeSink()
		v.setRate(600_000)
		w := newSimWorld(t, Options{}, twoLayers(), map[model.SessionID]*fakeSink{2: v})
		defer w.close()
		w.src.run(30 * time.Second)
		st := w.state(t, 2)
		if st.Layer != 1 || st.MaxTemporal > 1 {
			t.Fatalf("600 kbit/s viewer: %+v", st)
		}
		before, asks, got := w.r.Stats(), w.src.askCount(1)+w.src.askCount(0), received(t, v)
		w.src.run(60 * time.Second)
		after := w.r.Stats()
		if d := after.Congested - before.Congested; d > 2 {
			t.Fatalf("%d congestion resets in a minute", d)
		}
		if d := w.src.askCount(1) + w.src.askCount(0) - asks; d > 15 {
			t.Fatalf("%d keyframe requests in a minute", d)
		}
		if rate := float64(received(t, v)-got) * 8 / 60; rate < 250_000 {
			t.Fatalf("only %.0f bit/s reached the viewer", rate)
		}
	})
}

func TestAdaptPausedLayer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := newFakeSink()
		w := newSimWorld(t, Options{}, twoLayers(), map[model.SessionID]*fakeSink{2: v})
		defer w.close()
		w.src.run(20 * time.Second)
		if st := w.state(t, 2); st.Layer != 0 {
			t.Fatalf("before the pause: %+v", st)
		}
		// The sharer pauses its top layer: within the pause rule's 3 s
		// (and a keyframe) the viewer is on layer 1.
		w.src.setPaused(0, true)
		w.src.run(4 * time.Second)
		if st := w.state(t, 2); st.Layer != 1 {
			t.Fatalf("after the pause: %+v", st)
		}
		// It does not step up to the paused layer.
		w.src.run(20 * time.Second)
		if st := w.state(t, 2); st.Layer != 1 || st.Target != 1 {
			t.Fatalf("paused layer targeted: %+v", st)
		}
		w.src.setPaused(0, false)
		w.src.run(30 * time.Second)
		if st := w.state(t, 2); st.Layer != 0 {
			t.Fatalf("after the pause ended: %+v", st)
		}
	})
}

// fakeTranscoder emits real 320x180 frames: s320-00 for each source
// keyframe, deltas s320-01.. for every third source frame.
type fakeTranscoder struct {
	t       testing.TB
	emit    func(wire.VideoFrame)
	bitrate int
	mu      sync.Mutex
	pushed  int
	closed  bool
	n       int
	bad     bool // emit garbage
}

func (f *fakeTranscoder) Push(src wire.VideoFrame) {
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		return
	}
	f.pushed++
	var out *wire.VideoFrame
	switch {
	case src.Keyframe:
		f.n = 0
		out = &wire.VideoFrame{Keyframe: true, Data: vector(f.t, "real/s320-00.bin")}
	case f.pushed%3 == 0:
		f.n++
		out = &wire.VideoFrame{TS: uint32(f.n) * 100_000, Data: vector(f.t, fmt.Sprintf("real/s320-%02d.bin", 1+(f.n-1)%7))}
	}
	bad := f.bad
	f.mu.Unlock()
	if out != nil {
		if bad {
			out.Data = []byte{0, 1, 2, 3}
		}
		f.emit(*out)
	}
}

func (f *fakeTranscoder) Close() error {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
	return nil
}

type fakeFactory struct {
	t    testing.TB
	mu   sync.Mutex
	made []*fakeTranscoder
	src  []vp9.Config
	out  []vp9.Config
	fps  []int
	bad  bool
}

func (ff *fakeFactory) start(src, out vp9.Config, fps, bitrate int, emit func(wire.VideoFrame)) (Transcoder, error) {
	ff.mu.Lock()
	defer ff.mu.Unlock()
	tc := &fakeTranscoder{t: ff.t, emit: emit, bitrate: bitrate, bad: ff.bad}
	ff.made = append(ff.made, tc)
	ff.src, ff.out, ff.fps = append(ff.src, src), append(ff.out, out), append(ff.fps, fps)
	return tc, nil
}

func (ff *fakeFactory) all() []*fakeTranscoder {
	ff.mu.Lock()
	defer ff.mu.Unlock()
	return append([]*fakeTranscoder(nil), ff.made...)
}

func (ff *fakeFactory) running() int {
	n := 0
	for _, t := range ff.all() {
		t.mu.Lock()
		if !t.closed {
			n++
		}
		t.mu.Unlock()
	}
	return n
}

// tcLayers: 640x360 at 1 Mbit/s, 320x180 at 600 kbit/s (L1T3), and the
// transcoded 320x180 at 250 kbit/s (what the actor lists for them).
func tcLayers() []Layer {
	return []Layer{
		{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 3}, Bitrate: 1_000_000},
		{Config: vp9.Config{Width: 320, Height: 180, TemporalLayers: 3}, Bitrate: 600_000},
		{Config: vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}, Bitrate: 250_000, Transcoded: true},
	}
}

func TestTranscodedLayer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ff := &fakeFactory{t: t}
		fast, slow := newFakeSink(), newFakeSink()
		slow.setRate(200_000)
		w := newSimWorld(t, Options{Transcode: ff.start}, tcLayers(), map[model.SessionID]*fakeSink{2: fast, 3: slow})
		defer w.close()
		w.src.run(40 * time.Second)
		if st := w.state(t, 3); st.Layer != 2 {
			t.Fatalf("200 kbit/s viewer: %+v", st)
		}
		if st := w.state(t, 2); st.Layer == 2 {
			t.Fatalf("fast viewer on the transcoded layer: %+v", st)
		}
		made := ff.all()
		if len(made) == 0 || ff.running() != 1 {
			t.Fatalf("%d transcoders made, %d running", len(made), ff.running())
		}
		if ff.src[0] != (vp9.Config{Width: 320, Height: 180, TemporalLayers: 3}) ||
			ff.out[0] != (vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}) || ff.fps[0] != TranscodeFPS {
			t.Fatalf("factory got src %+v out %+v fps %d", ff.src[0], ff.out[0], ff.fps[0])
		}
		for _, tc := range made {
			if tc.bitrate < TranscodeMinBitrate || tc.bitrate > TranscodeMaxBitrate {
				t.Fatalf("bitrate %d", tc.bitrate)
			}
		}
		// The last transcoder runs at 0.7 x the viewer's ~200 kbit/s.
		if b := made[len(made)-1].bitrate; b < 120_000 || b > 200_000 {
			t.Fatalf("transcoder bitrate %d for a 200 kbit/s viewer", b)
		}
		// The viewer gets the transcoder's real VP9 on layer 2 streams.
		var tcFrames int
		for _, s := range slow.all() {
			h, fs := s.parse(t)
			if h.Layer == 2 {
				tcFrames += len(fs)
				for i, f := range fs {
					if _, err := vp9.ParseFrame(f.Data, vp9.Config{Width: 320, Height: 180}); err != nil || f.Keyframe != (i == 0) {
						t.Fatalf("transcoded frame %d: %v", i, err)
					}
				}
			}
		}
		if tcFrames < 50 {
			t.Fatalf("%d transcoded frames reached the viewer", tcFrames)
		}
		checkStreams(t, slow, tcLayers())

		// The slow viewer leaves: the transcoder stops 30 s later.
		w.in.Shares[0].Viewers = w.in.Shares[0].Viewers[:1]
		w.r.Publish(w.in)
		w.src.run(25 * time.Second)
		if ff.running() != 1 {
			t.Fatal("transcoder stopped before the linger time")
		}
		w.src.run(10 * time.Second)
		if ff.running() != 0 || w.r.Stats().Transcoders != 0 {
			t.Fatalf("transcoder still running (%d, stats %d)", ff.running(), w.r.Stats().Transcoders)
		}
	})
}

// TestTranscodeCap: past MaxTranscoders a viewer that needs one stays on
// the smallest client layer at the lowest temporal layer.
func TestTranscodeCap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ff := &fakeFactory{t: t}
		a, b := newFakeSink(), newFakeSink()
		a.setRate(200_000)
		b.setRate(200_000)
		r := NewRelay(Options{Transcode: ff.start, MaxTranscoders: 1, Logger: quietLogger()})
		src7 := newSim(t, r, 7, tcLayers(), 5*time.Second, 2*time.Second)
		src8 := newSim(t, r, 8, tcLayers(), 5*time.Second, 2*time.Second)
		r.SetHooks(Hooks{Keyframe: func(s uint32, l int) { src7.hook(s, l); src8.hook(s, l) }})
		r.Publish(&Input{MaxBitrate: 4_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{
			{ID: 7, Sender: 1, Layers: tcLayers(), Viewers: []Viewer{{Session: 3, Sink: a}}},
			{ID: 8, Sender: 2, Layers: tcLayers(), Viewers: []Viewer{{Session: 3, Sink: b}}},
		}})
		defer r.Publish(&Input{})
		for t0 := time.Duration(0); t0 < 40*time.Second; t0 += frameDT {
			src7.tick()
			src8.tick()
			time.Sleep(frameDT)
		}
		if r.Stats().Transcoders != 1 || ff.running() != 1 {
			t.Fatalf("%d transcoders running", ff.running())
		}
		s7, _ := r.ViewerState(7, 3)
		s8, _ := r.ViewerState(8, 3)
		on, off := s7, s8
		if s8.Layer == 2 {
			on, off = s8, s7
		}
		if on.Layer != 2 || off.Layer != 1 || off.MaxTemporal != 0 {
			t.Fatalf("viewer states %+v / %+v", s7, s8)
		}
	})
}

// TestTranscodeInvalidOutput: output that fails validation is not relayed.
func TestTranscodeInvalidOutput(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ff := &fakeFactory{t: t, bad: true}
		slow := newFakeSink()
		slow.setRate(200_000)
		w := newSimWorld(t, Options{Transcode: ff.start}, tcLayers(), map[model.SessionID]*fakeSink{3: slow})
		defer w.close()
		w.src.run(40 * time.Second)
		if s := w.r.Stats(); s.TranscodeInvalid == 0 || s.TranscodeFrames != 0 {
			t.Fatalf("stats %+v", s)
		}
		for _, s := range slow.all() {
			if h, fs := s.parse(t); h.Layer == 2 && len(fs) > 0 {
				t.Fatal("invalid transcoder output relayed")
			}
		}
	})
}

// TestAdaptBackoffResetsOnSuccess: failed up steps double the wait before
// the next one, and an up step that held for UpRetryWindow brings it back
// to UpStable, so the rungs of a recovery follow at the normal pace instead
// of each waiting out the backoff of the probes that failed before it.
// (Seen in e2e-screenshare-net's change phase: after failed probes at
// 2 Mbit/s and 600 kbit/s the wait was 20 s, and every rung back up to
// 20 Mbit/s waited it again: 25 s and more to the full layer.)
func TestAdaptBackoffResetsOnSuccess(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		layers := []Layer{
			{Config: vp9.Config{Width: 1920, Height: 1080, TemporalLayers: 1}, Bitrate: 3_000_000},
			{Config: vp9.Config{Width: 1280, Height: 720, TemporalLayers: 1}, Bitrate: 1_000_000},
			{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 1}, Bitrate: 300_000, Transcoded: true},
		}
		w := newSimWorld(t, Options{Transcode: (&fakeFactory{t: t}).start}, layers, map[model.SessionID]*fakeSink{2: newFakeSink()})
		defer w.close()
		tun := DefaultTuning()
		f := w.r.snap.Load().byID[7].fwd[0]
		f.mu.Lock()
		defer f.mu.Unlock()
		const both = 0b11 // both client layers send
		t0 := time.Now()
		// switchTo is the target layer's keyframe reaching the viewer.
		switchTo := func(at time.Time) {
			f.layer, f.lastSwitch = f.target, at
		}
		f.layer, f.target, f.dropping, f.started = 1, 1, false, t0
		f.est = estimator{} // no estimate: the steps are the policy's alone

		// Calm on the small layer: an up step (a probe) to the top.
		at := t0.Add(tun.UpStable)
		if f.up(at, both); f.target != 0 {
			t.Fatalf("no up step after %s calm: target %d", tun.UpStable, f.target)
		}
		switchTo(at)
		// It fails, and the link drops further: two down steps within the
		// retry window, the wait doubled once (the second is the link
		// getting worse, not the probe failing again).
		at = at.Add(500 * time.Millisecond)
		f.down(at, false)
		switchTo(at)
		at = at.Add(3 * time.Second)
		f.down(at, false)
		switchTo(at)
		if f.target != 2 || f.upWait != 2*tun.UpStable {
			t.Fatalf("after the failed probe and the drop: target %d, wait %s; want 2, %s", f.target, f.upWait, 2*tun.UpStable)
		}
		// The link recovers: the first up step after the wait...
		if f.up(at.Add(2*tun.UpStable-time.Millisecond), both); f.target != 2 {
			t.Fatalf("up step before the wait: target %d", f.target)
		}
		at = at.Add(2 * tun.UpStable)
		if f.up(at, both); f.target != 1 {
			t.Fatalf("no up step after the wait: target %d", f.target)
		}
		switchTo(at)
		// ...holds for the retry window, and the next rung follows right
		// then (not 20 s after the first), the wait back at UpStable.
		if f.up(at.Add(tun.UpRetryWindow-time.Millisecond), both); f.target != 1 || f.upWait != 2*tun.UpStable {
			t.Fatalf("before the up step held %s: target %d, wait %s", tun.UpRetryWindow, f.target, f.upWait)
		}
		at = at.Add(tun.UpRetryWindow)
		if f.up(at, both); f.target != 0 || f.upWait != tun.UpStable {
			t.Fatalf("after a held up step: target %d, wait %s; want 0, %s", f.target, f.upWait, tun.UpStable)
		}
		switchTo(at)
		// A probe that fails late in the window (the queue builds slowly)
		// is a failure all the same: up() running meanwhile does not count
		// it as held, and the wait doubles.
		f.up(at.Add(tun.UpRetryWindow-2*time.Second), both)
		at = at.Add(tun.UpRetryWindow - time.Second)
		f.down(at, false)
		switchTo(at)
		if f.upWait != 2*tun.UpStable {
			t.Fatalf("probe failed after %s: wait %s, want %s", tun.UpRetryWindow-time.Second, f.upWait, 2*tun.UpStable)
		}
	})
}

// TestUpSwitchStartsOverOnANewGOP: a new GOP of the layer being watched
// while an up switch is under way opens a stream newer than the switch's,
// and a viewer refuses a stream older than one it has: the switch is
// abandoned (its stream reset with 0x11) and asked for again, rather than
// made on a stream the viewer has refused (seen in e2e-screenshare-net:
// the viewer's next write failed and it was sent down again).
func TestUpSwitchStartsOverOnANewGOP(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := newFakeSink()
		v.shared = true
		v.setRate(1_000_000)
		r := NewRelay(Options{Logger: quietLogger()})
		var mu sync.Mutex
		var asks []int
		r.SetHooks(Hooks{Keyframe: func(_ uint32, l int) { mu.Lock(); asks = append(asks, l); mu.Unlock() }})
		r.Publish(&Input{MaxBitrate: 4_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{{ID: 7, Sender: 1, Layers: upSwitchLayers(), Viewers: []Viewer{{Session: 2, Sink: v}}}}})
		defer r.Publish(&Input{})
		e := r.snap.Load().byID[7]
		f := e.fwd[0]
		send := func(l int, gop uint32, key bool, n int) {
			e.live.relay(e.fwd, l, gop, wire.VideoFrame{Keyframe: key, Data: make([]byte, n)})
		}
		send(1, 1, true, 2_000)
		send(1, 1, false, 500)
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()
		f.mu.Lock()
		f.target, f.lastUp = 0, time.Now()
		f.mu.Unlock()
		send(0, 1, true, 100_000) // 0.8 s on this link
		time.Sleep(50 * time.Millisecond)
		send(1, 1, false, 500)
		mu.Lock()
		asks = nil
		mu.Unlock()
		send(1, 2, true, 2_000) // the watched layer's next GOP
		time.Sleep(50 * time.Millisecond)
		send(1, 2, false, 500)
		time.Sleep(200 * time.Millisecond)
		synctest.Wait()
		ss := v.all()
		if len(ss) != 3 {
			t.Fatalf("%d streams, want 3 (layer 1, the switch's, layer 1's next)", len(ss))
		}
		if reset, _ := ss[1].state(); reset != wire.VideoResetSuperseded {
			t.Fatalf("the switch's stream: reset %#x, want 0x11", reset)
		}
		f.mu.Lock()
		pend, target := f.pend, f.target
		f.mu.Unlock()
		if pend != nil || target != 0 {
			t.Fatalf("after the new GOP: pending %v, target %d (want none, 0: still switching up)", pend != nil, target)
		}
		mu.Lock()
		defer mu.Unlock()
		if !slices.Contains(asks, 0) {
			t.Fatalf("keyframe asks %v: the switch's layer not asked again", asks)
		}
		h1, _ := ss[1].parse(t)
		h2, fs := ss[2].parse(t)
		if h2.GOP <= h1.GOP || len(fs) != 2 {
			t.Fatalf("layer 1's next stream: gop %d after the switch's %d, %d frames", h2.GOP, h1.GOP, len(fs))
		}
	})
}

// TestAdaptAbandonedProbeBackoff: a probe abandoned before its switch was
// made (make before break: the viewer never stopped watching its layer)
// doubles the wait only up to twice the calm period, however often it
// fails; one that switched and then failed doubles on as before
// (TestAdaptBackoffResetsOnSuccess). Seen: a probe that failed just
// before the link came back held a 600k -> 20M recovery 20 s more.
func TestAdaptAbandonedProbeBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newSimWorld(t, Options{Transcode: (&fakeFactory{t: t}).start}, tcLayers(), map[model.SessionID]*fakeSink{2: newFakeSink()})
		defer w.close()
		tun := DefaultTuning()
		f := w.r.snap.Load().byID[7].fwd[0]
		f.mu.Lock()
		defer f.mu.Unlock()
		const both = 0b11
		t0 := time.Now()
		f.layer, f.target, f.dropping, f.started = 2, 2, false, t0
		f.est = estimator{}
		at := t0
		for i := range 4 {
			at = at.Add(f.upWait)
			if f.up(at, both); f.target != 1 {
				t.Fatalf("probe %d: no up step after %s: target %d", i, f.upWait, f.target)
			}
			// Its keyframe does not get through in time: down, unswitched.
			at = at.Add(450 * time.Millisecond)
			f.down(at, false)
			if f.target != 2 || f.layer != 2 {
				t.Fatalf("probe %d abandoned: layer %d target %d", i, f.layer, f.target)
			}
			if f.upWait != 2*tun.UpStable {
				t.Fatalf("after abandoned probe %d: wait %s, want %s", i, f.upWait, 2*tun.UpStable)
			}
		}
	})
}

// TestAdaptOneRungPerCongestion: while a switch to a smaller layer waits
// for that layer's keyframe, a queue delay that is still high (the larger
// layer's frames are still queued) is no reason to step down again; an
// overflow still is. (Seen in e2e-screenshare-net: a 2 Mbit/s viewer of a
// high-quality share whose probe of the top layer failed went on to the
// transcoded layer, two rungs below the one that fits.)
func TestAdaptOneRungPerCongestion(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		layers := []Layer{
			{Config: vp9.Config{Width: 1920, Height: 1080, TemporalLayers: 1}, Bitrate: 3_000_000},
			{Config: vp9.Config{Width: 1280, Height: 720, TemporalLayers: 1}, Bitrate: 1_000_000},
			{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 1}, Bitrate: 300_000, Transcoded: true},
		}
		w := newSimWorld(t, Options{Transcode: (&fakeFactory{t: t}).start}, layers, map[model.SessionID]*fakeSink{2: newFakeSink()})
		defer w.close()
		tun := DefaultTuning()
		f := w.r.snap.Load().byID[7].fwd[0]
		f.mu.Lock()
		defer f.mu.Unlock()
		t0 := time.Now()
		f.layer, f.target, f.dropping, f.started = 0, 0, false, t0
		if f.down(t0, false); f.target != 1 {
			t.Fatalf("first down step: target %d, want 1", f.target)
		}
		// The small layer's keyframe has not come yet: no second step,
		// however long the delay stays high.
		for _, d := range []time.Duration{tun.DownHold, 2 * tun.DownHold, 3 * tun.DownHold} {
			if f.down(t0.Add(d), false); f.target != 1 {
				t.Fatalf("down step %s later with the switch pending: target %d, want 1", d, f.target)
			}
		}
		// An overflow is forced: it goes on down.
		if f.down(t0.Add(4*tun.DownHold), true); f.target != 2 {
			t.Fatalf("forced down step: target %d, want 2", f.target)
		}
		// Once switched, the next congestion steps from there as before.
		f.layer, f.target = 1, 1
		if f.down(t0.Add(6*tun.DownHold), false); f.target != 2 {
			t.Fatalf("down step after the switch: target %d, want 2", f.target)
		}
	})
}

// upSwitchLayers: 1080p and 720p, no temporal layers.
func upSwitchLayers() []Layer {
	return []Layer{
		{Config: vp9.Config{Width: 1920, Height: 1080, TemporalLayers: 1}, Bitrate: 3_000_000},
		{Config: vp9.Config{Width: 1280, Height: 720, TemporalLayers: 1}, Bitrate: 800_000},
	}
}

// upSwitch: a viewer behind one link of rate bits/s (its streams share it)
// watches the 720p layer for a second, then is switched up (as up() does)
// and the top layer starts with a keyframe of big bytes; both layers then
// go on at 30 fps for d (the top layer's deltas only with topDeltas: a
// sharer whose cap that keyframe used up skips them for a while), and the
// source answers keyframe requests on the next frame. It returns the
// viewer, its forwarder and when the switch was asked for.
func upSwitch(t *testing.T, rate float64, big int, topDeltas bool, d time.Duration) (*fakeSink, *forwarder, time.Time) {
	t.Helper()
	v := newFakeSink()
	v.shared = true
	v.setRate(rate)
	r := NewRelay(Options{Logger: quietLogger()})
	var mu sync.Mutex
	var want uint8
	r.SetHooks(Hooks{Keyframe: func(_ uint32, l int) { mu.Lock(); want |= bit(l); mu.Unlock() }})
	in := &Input{MaxBitrate: 4_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{{ID: 7, Sender: 1, Layers: upSwitchLayers(), Viewers: []Viewer{{Session: 2, Sink: v}}}}}
	r.Publish(in)
	t.Cleanup(func() { r.Publish(&Input{}) })
	e := r.snap.Load().byID[7]
	f := e.fwd[0]
	gop := [2]uint32{}
	sizes := [2][2]int{{12_500, big}, {3_300, 20_000}} // [layer][key]
	send := func(l int, key bool) {
		mu.Lock()
		if want&bit(l) != 0 {
			key, want = true, want&^bit(l)
		}
		mu.Unlock()
		if key {
			gop[l]++
		}
		k := 0
		if key {
			k = 1
		}
		e.live.relay(e.fwd, l, gop[l], wire.VideoFrame{Keyframe: key, Data: make([]byte, sizes[l][k])})
	}
	send(1, true)
	for range 30 {
		time.Sleep(frameDT)
		send(1, false)
	}
	synctest.Wait()
	f.mu.Lock()
	layer := f.layer
	f.target, f.targetT, f.lastUp = 0, 0, time.Now()
	f.mu.Unlock()
	if layer != 1 {
		t.Fatalf("start: layer %d, want 1", layer)
	}
	asked := time.Now()
	send(0, true)
	sizes[0][1] = 150_000 // later keyframes of the top layer
	for el := time.Duration(0); el < d; el += frameDT {
		send(1, false)
		time.Sleep(frameDT)
		if topDeltas {
			send(0, false)
		}
	}
	synctest.Wait()
	return v, f, asked
}

// longestGap is the longest time without a frame written to the viewer,
// over all its streams, from from to to.
func longestGap(v *fakeSink, from, to time.Time) time.Duration {
	var ts []time.Time
	for _, s := range v.all() {
		ts = append(ts, s.frameTimes()...)
	}
	slices.SortFunc(ts, func(a, b time.Time) int { return a.Compare(b) })
	last, gap := from, time.Duration(0)
	for _, x := range ts {
		if x.Before(from) || x.After(to) {
			continue
		}
		gap = max(gap, x.Sub(last))
		last = x
	}
	return max(gap, to.Sub(last))
}

// TestUpSwitchKeepsTheViewerWatching: a switch up does not stop the layer
// the viewer is watching while the larger layer's keyframe is on its way
// (make before break). Seen in e2e-screenshare-net: a 2 Mbit/s
// viewer of a high-quality share probed the top layer, whose 740 KB
// keyframe took 3 s on its link, and saw nothing for those 3 s; an 800k
// or 400k viewer probing 720p froze 1.2-2.2 s the same way.
func TestUpSwitchKeepsTheViewerWatching(t *testing.T) {
	t.Run("probe fails, top deltas skipped", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// A link that cannot carry the keyframe in time: the probe fails,
			// and the small layer never stops.
			v, f, at := upSwitch(t, 2_000_000, 740_000, false, 4*time.Second)
			if g := longestGap(v, at, time.Now()); g > 250*time.Millisecond {
				t.Errorf("2 Mbit/s viewer: %s without a frame during the switch", g)
			}
			f.mu.Lock()
			layer, target := f.layer, f.target
			f.mu.Unlock()
			if layer != 1 || target != 1 {
				t.Errorf("2 Mbit/s viewer after the failed probe: layer %d target %d, want 1 1", layer, target)
			}
			checkStreams(t, v, upSwitchLayers())
		})
	})
	t.Run("probe fails", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// The same with the top layer's deltas coming on: they no longer
			// fit behind the keyframe either.
			v, f, at := upSwitch(t, 1_500_000, 150_000, true, 4*time.Second)
			t.Logf("1.5 Mbit/s: longest gap %s, layers %v", longestGap(v, at, time.Now()), checkStreams(t, v, upSwitchLayers()))
			if g := longestGap(v, at, time.Now()); g > 250*time.Millisecond {
				t.Errorf("1.5 Mbit/s viewer: %s without a frame during the switch", g)
			}
			f.mu.Lock()
			layer, target := f.layer, f.target
			f.mu.Unlock()
			if layer != 1 || target != 1 {
				t.Errorf("1.5 Mbit/s viewer after the failed probe: layer %d target %d, want 1 1", layer, target)
			}
			checkStreams(t, v, upSwitchLayers())
		})
	})
	t.Run("probe holds", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// A link that carries it: the viewer switches, without a gap either.
			v, f, at := upSwitch(t, 50_000_000, 740_000, true, 3*time.Second)
			if g := longestGap(v, at, time.Now()); g > 200*time.Millisecond {
				t.Errorf("50 Mbit/s viewer: %s without a frame during the switch", g)
			}
			f.mu.Lock()
			layer := f.layer
			f.mu.Unlock()
			if layer != 0 {
				t.Errorf("50 Mbit/s viewer: layer %d after the switch, want 0", layer)
			}
			if ls := checkStreams(t, v, upSwitchLayers()); ls[len(ls)-1] != 0 {
				t.Errorf("50 Mbit/s viewer's streams: layers %v", ls)
			}
		})
	})
}

// TestTranscoderLeavesHeadroom: the transcoded layer runs well below the
// link of the slowest viewer it serves, with room for keyframes (the
// transcoder's are every 2 s, on a half-second rate buffer) and QUIC's own
// bytes, which the estimate does not count; and a transcoder running above
// that comes down, also when its viewer's estimate fell by less than half
// (the transcoder started on an older, higher one). Before, in
// e2e-screenshare-net the transcoder of a 400 kbit/s viewer ran at 400
// kbit/s, about 100% of the link: ~51 tail drops per 30 s and freezes of
// 1.1-1.4 s. It ran at 0.8 x the estimate, and was restarted only for a
// change of more than half.
func TestTranscoderLeavesHeadroom(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		layers := []Layer{
			{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 1}, Bitrate: 2_000_000},
			{Config: vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}, Bitrate: 800_000},
			{Config: vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}, Bitrate: 250_000, Transcoded: true},
		}
		ff := &fakeFactory{t: t}
		v := newFakeSink()
		win := v.setWindow(20_000_000, 64<<10)
		w := newSimWorld(t, Options{Transcode: ff.start}, layers, map[model.SessionID]*fakeSink{2: v})
		defer w.close()
		w.src.run(20 * time.Second)
		if st := w.state(t, 2); st.Layer != 0 {
			t.Fatalf("20 Mbit/s viewer: %+v", st)
		}
		const rate = 400_000
		win.setRate(rate)
		w.src.run(60 * time.Second)
		// (Not in the middle of a probe of the layer above.)
		for range 10 {
			if w.state(t, 2).Layer == 2 {
				break
			}
			w.src.run(time.Second)
		}
		st := w.state(t, 2)
		if st.Layer != 2 {
			t.Fatalf("400 kbit/s viewer: %+v, want the transcoded layer", st)
		}
		bitrates := func() []int {
			var out []int
			for _, tc := range ff.all() {
				out = append(out, tc.bitrate)
			}
			return out
		}
		b := bitrates()
		t.Logf("transcoder bitrates %v, estimate %.0f", b, st.Estimate)
		if last := b[len(b)-1]; last > rate*3/4 || last < rate/2 {
			t.Errorf("transcoder at %d bit/s for a %d bit/s viewer (estimate %.0f), want 50-75%% of its link", last, rate, st.Estimate)
		}

		// The transcoder runs at the 400 kbit/s cap, started on an estimate
		// from before the viewer's link dropped; then the viewer's link is
		// measured again at 400 kbit/s.
		f := w.r.snap.Load().byID[7].fwd[0]
		setEstimate := func(e float64) {
			f.mu.Lock()
			f.est = estimator{est: e, at: time.Now(), samples: 1}
			f.mu.Unlock()
		}
		setEstimate(2_000_000)
		w.r.snap.Load().byID[7].live.tcRestart()
		w.src.run(time.Second)
		if b = bitrates(); b[len(b)-1] != TranscodeMaxBitrate {
			t.Fatalf("transcoder bitrates %v after a 2 Mbit/s estimate, want a restart at %d", b, TranscodeMaxBitrate)
		}
		setEstimate(rate)
		w.src.run(11 * time.Second)
		b = bitrates()
		t.Logf("transcoder bitrates %v", b)
		if last := b[len(b)-1]; last > rate*3/4 {
			t.Errorf("transcoder at %d bit/s 11 s after its viewer's estimate came down to %d bit/s, want at most 75%% of it (bitrates %v)", last, rate, b)
		}
	})
}

// TestAdaptEstimateBehindACongestionWindow: a viewer's bandwidth estimate
// follows its link's rate when, as with QUIC, a write that fits the
// congestion window returns at once (fakeWindow). The bug: writes that fit
// the window were counted as samples (a keyframe written "in no time", the
// first frames of a backlog), and the estimate of a 2 Mbit/s viewer read
// 7-31 Mbit/s, of an 800 kbit/s one 8-13 Mbit/s, so the relay kept probing
// layers the link could not carry. With recover, the link then goes to
// 20 Mbit/s, and the viewer must find that out within e2e-screenshare-net's
// 30 s budget although its estimate is right, and so low: a link with room
// is not measured, the estimate gets old, and the relay probes. (The 800k
// viewer, one temporal layer short of the top, recovers in 31 s: its failed
// probes of that layer doubled the wait to 20 s, the policy's backoff; it
// took 32 s before this fix.)
func TestAdaptEstimateBehindACongestionWindow(t *testing.T) {
	for _, c := range []struct {
		name    string
		rate    float64
		win     int
		layers  []Layer
		recover bool
	}{
		{"2M", 2_000_000, 64 << 10, twoLayers(), true},
		{"800k", 800_000, 32 << 10, tcLayers(), false},
		{"600k", 600_000, 24 << 10, tcLayers(), true},
		{"400k", 400_000, 16 << 10, tcLayers(), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				v := newFakeSink()
				win := v.setWindow(c.rate, c.win)
				w := newSimWorld(t, Options{Transcode: (&fakeFactory{t: t}).start}, c.layers, map[model.SessionID]*fakeSink{2: v})
				defer w.close()
				w.src.run(20 * time.Second)
				lo, hi := 0.0, 0.0
				for range 40 {
					w.src.run(time.Second)
					e := w.state(t, 2).Estimate
					if lo == 0 || e < lo {
						lo = e
					}
					hi = max(hi, e)
				}
				t.Logf("%s viewer: estimate %.0f..%.0f bit/s, %+v", c.name, lo, hi, w.r.Stats())
				if lo < 0.5*c.rate || hi > 1.5*c.rate {
					t.Errorf("%s viewer: estimate %.0f..%.0f bit/s over 40 s, want within %.0f..%.0f", c.name, lo, hi, 0.5*c.rate, 1.5*c.rate)
				}
				if !c.recover {
					return
				}
				win.setRate(20_000_000)
				back := time.Now()
				top := func() bool { st := w.state(t, 2); return st.Layer == 0 && st.MaxTemporal == 2 }
				for !top() && time.Since(back) < time.Minute {
					w.src.run(time.Second)
				}
				if !top() || time.Since(back) > 30*time.Second {
					t.Errorf("%s -> 20M: %+v after %s, want the full top layer within 30 s", c.name, w.state(t, 2), time.Since(back))
				}
				t.Logf("%s -> 20M: the full top layer after %s", c.name, time.Since(back))
			})
		})
	}
}
