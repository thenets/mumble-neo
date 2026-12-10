package camera

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// realFrame is a recorded 320x180 VP9 frame (vp9/testdata/real): 00 and 08
// are keyframes, the rest deltas.
func realFrame(t testing.TB, i int) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "vp9", "testdata", "real", fmt.Sprintf("s320-%02d.bin", i)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func deltaFrame(t testing.TB, n int) []byte { return realFrame(t, 1+n%7) }

// fakeUp is an UpStream the test drives: Pending is what the transport has
// not taken yet (0: it took everything).
type fakeUp struct {
	hdr      []byte
	budget   int
	data     bytes.Buffer
	pending  int
	failed   bool
	finished bool
	reset    bool
	code     uint32
	peer     uint32
	hasPeer  bool
}

func (f *fakeUp) Write(b []byte) bool {
	if f.failed || f.finished {
		return false
	}
	f.data.Write(b)
	return true
}
func (f *fakeUp) DesiredSize() (int, bool) { return f.budget - f.pending, !f.failed }
func (f *fakeUp) Buffered() int            { return f.pending }
func (f *fakeUp) Finish()                  { f.finished = true }
func (f *fakeUp) Reset(code uint32)        { f.reset, f.code, f.failed = true, code, true }
func (f *fakeUp) PeerCode() (uint32, bool) { return f.peer, f.hasPeer }

type upRec struct{ streams []*fakeUp }

func (r *upRec) open(hdr []byte, budget int) UpStream {
	f := &fakeUp{hdr: append([]byte(nil), hdr...), budget: budget}
	r.streams = append(r.streams, f)
	return f
}

func (r *upRec) last() *fakeUp { return r.streams[len(r.streams)-1] }

// readFrames parses what was written on a stream (the header is apart).
func readFrames(t testing.TB, f *fakeUp) []wire.VideoFrame {
	t.Helper()
	r := bytes.NewReader(f.data.Bytes())
	var out []wire.VideoFrame
	for r.Len() > 0 {
		vf, err := wire.ReadVideoFrame(r, nil, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, vf)
	}
	return out
}

func small320(cfg Config) SenderOptions {
	return SenderOptions{ShareID: 7, Ladder: Ladder(320, 180, QualityAuto, cfg), TemporalLayers: 1, Config: cfg}
}

const frameMs = 1000.0 / 30

// pump runs n frames at 30 fps from *now, submitting every ordered layer
// with recorded frames (a keyframe when ordered).
func pump(t testing.TB, s *Sender, now *float64, n int, seq *int) []Order {
	t.Helper()
	var orders []Order
	for range n {
		o := s.Frame(*now, 0)
		orders = append(orders, o)
		for li, l := range o.Layers {
			if !l.Encode {
				continue
			}
			var data []byte
			flags := SubmitFlags(0)
			if l.Keyframe {
				data, flags = realFrame(t, 0), SubmitKeyframe
			} else {
				data = deltaFrame(t, *seq)
				*seq++
			}
			if err := s.Submit(*now+5, o.Frame, li, flags, 0, data); err != nil && !errors.Is(err, ErrDropped) {
				t.Fatalf("submit %d: %v", o.Frame, err)
			}
		}
		*now += frameMs
	}
	return orders
}

func TestSenderOneGopPerStream(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	orders := pump(t, s, &now, 10, &seq)
	if !orders[0].Layers[0].Keyframe || orders[0].Encode != 1 || orders[0].ShareID != 7 {
		t.Fatalf("first order %+v", orders[0])
	}
	if len(rec.streams) != 1 {
		t.Fatalf("%d streams", len(rec.streams))
	}
	st := rec.streams[0]
	want := append([]byte{byte(wire.StreamCameraUp)}, wire.AppendVideoUpHeader(nil, wire.VideoHeader{ShareID: 7, Layer: 0, GOP: 1})...)
	if !bytes.Equal(st.hdr, want) {
		t.Fatalf("header %x, want %x", st.hdr, want)
	}
	frames := readFrames(t, st)
	if len(frames) != 10 || !frames[0].Keyframe || frames[0].TS != 0 {
		t.Fatalf("frames %d, first %+v", len(frames), frames[0].Keyframe)
	}
	// The whole stream passes the server's validator; ts grows.
	var g vp9.GOP
	for i, f := range frames {
		if _, err := g.Check(f.Keyframe, f.Temporal, f.Data, vp9.Config{Width: 320, Height: 180, TemporalLayers: 1}); err != nil {
			t.Fatalf("frame %d: %v", i, err)
		}
		if i > 0 && f.TS <= frames[i-1].TS {
			t.Fatalf("ts not increasing at %d", i)
		}
	}
	// A requested keyframe (a second after the last) opens gop 2 and
	// finishes gop 1.
	now = 1100
	s.RequestKeyframe(-1)
	o2 := pump(t, s, &now, 1, &seq)[0]
	if !o2.Layers[0].Keyframe || len(rec.streams) != 2 || !st.finished || st.reset {
		t.Fatalf("keyframe %v streams %d finished %v reset %v", o2.Layers[0].Keyframe, len(rec.streams), st.finished, st.reset)
	}
	if h := rec.last().hdr; h[len(h)-1] != 2 {
		t.Fatalf("second gop header %x", h)
	}
}

func TestSenderPeriodicKeyframesAndRequestThrottle(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	var keys []float64
	for range 30 * 9 {
		at := now
		if o := pump(t, s, &now, 1, &seq)[0]; o.Layers[0].Keyframe {
			keys = append(keys, at)
		}
		// Requests every frame: still at most one keyframe a second.
		if at > 5000 {
			s.RequestKeyframe(0)
		}
	}
	if len(keys) < 3 || keys[1] < KeyIntervalTopMs-frameMs || keys[1] > KeyIntervalTopMs+frameMs {
		t.Fatalf("keyframes at %v", keys)
	}
	for i := 1; i < len(keys); i++ {
		if keys[i]-keys[i-1] < MinKeyframeGapMs-1 {
			t.Fatalf("keyframes %v ms apart", keys[i]-keys[i-1])
		}
	}
	if n := len(keys); n < 5 {
		t.Fatalf("requests not honoured: %v", keys)
	}
}

func TestSenderSupersedesBehindGop(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	pump(t, s, &now, 3, &seq)
	first := rec.streams[0]
	first.pending = first.budget / 2 // a good part still unsent
	now = 1200
	s.RequestKeyframe(0)
	pump(t, s, &now, 1, &seq)
	if !first.reset || first.code != wire.VideoResetSuperseded {
		t.Fatalf("behind gop not superseded: reset %v code %#x", first.reset, first.code)
	}
	// At most two open per layer: a finished gop still sending is reset
	// when a third opens.
	second := rec.streams[1]
	pump(t, s, &now, 2, &seq)
	second.pending = 10 // under a quarter of the budget: finished, kept
	now += 1100
	s.RequestKeyframe(0)
	pump(t, s, &now, 1, &seq)
	if !second.finished || second.reset {
		t.Fatalf("second: finished %v reset %v", second.finished, second.reset)
	}
	now += 1100
	s.RequestKeyframe(0)
	pump(t, s, &now, 1, &seq)
	if !second.reset || second.code != wire.VideoResetSuperseded {
		t.Fatalf("third gop left the first open: reset %v", second.reset)
	}
	if st := s.Stats(now); st.Superseded != 2 {
		t.Fatalf("superseded %d", st.Superseded)
	}
}

func TestSenderBudgetSkip(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	pump(t, s, &now, 2, &seq)
	st := rec.streams[0]
	st.pending = st.budget + 64<<10 // over the budget even counting the keyframe
	ord := s.Frame(now, 0)
	if ord.Encode != 0 {
		t.Fatalf("frame ordered over the stream budget: %+v", ord)
	}
	if c := s.Stats(now).Layers[0]; c.Dropped == 0 {
		t.Fatalf("no drop counted: %+v", c)
	}
}

func TestSenderBucketSkipsAndKeyframeWaits(t *testing.T) {
	// 200 kbit/s at 8 KiB frames: the mirrored bucket holds about 18 KB.
	cfg := Config{MaxBitrate: 200_000, MaxFrameBytes: 16 << 10}
	rec := &upRec{}
	o := small320(cfg)
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	pump(t, s, &now, 90, &seq)
	c := s.Stats(now).Layers[0]
	if c.BucketSkips == 0 {
		t.Fatalf("no bucket skips at 200 kbit/s with %d frames: %+v", c.FramesEncoded, c)
	}
	// What went out stays within the server's bucket (rate and a second of
	// burst, plus the keyframe that opened it).
	sent := 0
	for _, st := range rec.streams {
		sent += st.data.Len()
	}
	if limit := 200_000/8*3 + 25_000 + 10<<10; sent > limit {
		t.Fatalf("sent %d bytes in 3 s, over %d", sent, limit)
	}
}

func TestSenderStaleTokens(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	ord := s.Frame(0, 0)
	// A restart: the next Sender continues the tokens.
	o2 := o
	o2.ShareID, o2.FrameBase, o2.ConfigGenBase = 8, s.LastToken(), s.ConfigGen()
	s2 := NewSender(o2, 10)
	if err := s2.Submit(10, ord.Frame, 0, SubmitKeyframe, 0, realFrame(t, 0)); !errors.Is(err, ErrStale) {
		t.Fatalf("old token: %v", err)
	}
	ord2 := s2.Frame(10, 0)
	if ord2.Frame <= ord.Frame || ord2.ConfigGen <= ord.ConfigGen {
		t.Fatalf("tokens or generations repeat: %d/%d %d/%d", ord.Frame, ord2.Frame, ord.ConfigGen, ord2.ConfigGen)
	}
	// Ordered but submitted after pendingTTL: forgotten.
	s2.Frame(10+pendingTTL+100, 0)
	if err := s2.Submit(10+pendingTTL+200, ord2.Frame, 0, SubmitKeyframe, 0, realFrame(t, 0)); !errors.Is(err, ErrStale) {
		t.Fatalf("expired token: %v", err)
	}
	// Unknown layer or a token never handed out.
	if err := s2.Submit(2000, ord2.Frame+100, 0, 0, 0, realFrame(t, 1)); !errors.Is(err, ErrStale) {
		t.Fatalf("future token: %v", err)
	}
	if err := s2.Submit(2000, ord2.Frame, 3, 0, 0, realFrame(t, 1)); !errors.Is(err, ErrStale) {
		t.Fatalf("bad layer: %v", err)
	}
}

func TestSenderRejectsInvalidFrames(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	// A delta handed in as the keyframe: rejected, never framed.
	ord := s.Frame(0, 0)
	if err := s.Submit(1, ord.Frame, 0, SubmitKeyframe, 0, realFrame(t, 1)); err == nil || errors.Is(err, ErrStale) {
		t.Fatalf("delta as keyframe: %v", err)
	}
	if len(rec.streams) != 0 {
		t.Fatal("an invalid keyframe opened a stream")
	}
	// The next frame is a keyframe again; garbage mid-GOP is rejected and
	// ends the GOP.
	ord = s.Frame(40, 0)
	if !ord.Layers[0].Keyframe {
		t.Fatal("no keyframe after a rejected one")
	}
	if err := s.Submit(41, ord.Frame, 0, SubmitKeyframe, 0, realFrame(t, 0)); err != nil {
		t.Fatal(err)
	}
	ord = s.Frame(80, 0)
	if err := s.Submit(81, ord.Frame, 0, 0, 0, []byte{0xff, 0x00, 0x12}); err == nil {
		t.Fatal("garbage accepted")
	}
	st := rec.streams[0]
	if len(readFrames(t, st)) != 1 || !st.finished {
		t.Fatalf("garbage framed or gop not ended (finished %v)", st.finished)
	}
	// A temporal id beyond the declared layers.
	ord = s.Frame(1200, 0)
	if !ord.Layers[0].Keyframe {
		t.Fatal("no keyframe after a broken gop")
	}
	s.Submit(1201, ord.Frame, 0, SubmitKeyframe, 0, realFrame(t, 0))
	ord = s.Frame(1240, 0)
	if err := s.Submit(1241, ord.Frame, 0, 0, 2, realFrame(t, 1)); err == nil {
		t.Fatal("temporal id 2 of 1 accepted")
	}
	if c := s.Stats(1300).Layers[0]; c.Invalid == 0 {
		t.Fatalf("invalid not counted: %+v", c)
	}
	// An encoder failure: the next frame is a keyframe.
	ord = s.Frame(2400, 0)
	s.Submit(2401, ord.Frame, 0, SubmitKeyframe, 0, realFrame(t, 0))
	ord = s.Frame(2440, 0)
	if err := s.Submit(2441, ord.Frame, 0, SubmitFailed, 0, nil); err != nil {
		t.Fatal(err)
	}
	if ord = s.Frame(2480, 0); !ord.Layers[0].Keyframe {
		t.Fatal("no keyframe after an encoder failure")
	}
}

func TestSenderBandwidthResetCuts(t *testing.T) {
	rec := &upRec{}
	o := small320(Config{})
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	pump(t, s, &now, 5, &seq)
	before := s.Rate().Bitrate
	gen := s.ConfigGen()
	st := rec.streams[0]
	st.failed, st.peer, st.hasPeer = true, wire.VideoResetBandwidth, true
	ord := pump(t, s, &now, 1, &seq)[0]
	if s.Rate().Bitrate != max(s.rc.topFloor(), round(float64(before)*0.6)) {
		t.Fatalf("bitrate %d after a 0x14 (was %d)", s.Rate().Bitrate, before)
	}
	if ord.ConfigGen == gen && s.ConfigGen() == gen {
		t.Fatal("encoder not reconfigured after the cut")
	}
	if c := s.Stats(now).Layers[0]; c.BandwidthResets != 1 {
		t.Fatalf("bandwidth resets %d", c.BandwidthResets)
	}
	// A new GOP follows, at most a second after the last keyframe.
	if len(rec.streams) != 1 {
		t.Fatalf("keyframe within a second of the last: %d streams", len(rec.streams))
	}
	now = 1100
	pump(t, s, &now, 1, &seq)
	if len(rec.streams) != 2 {
		t.Fatalf("no new gop after the reset: %d streams", len(rec.streams))
	}
}

func TestSenderOvershootCorrection(t *testing.T) {
	// 200 kbit/s ceiling: the recorded frames (about 1.3 KB each at 30 fps)
	// run well over 170 kbit/s, so the configured bitrate comes down.
	cfg := Config{MaxBitrate: 200_000}
	rec := &upRec{}
	o := small320(cfg)
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	first := s.Frame(0, 0).Layers[0].Bitrate
	now = 0
	pump(t, s, &now, 30*5, &seq)
	st := s.Stats(now).Layers[0]
	if st.Correction >= 1 || st.ConfiguredBitrate >= first {
		t.Fatalf("no correction: %+v (first %d)", st, first)
	}
}

func TestSenderRedeclaresInPlaceStep(t *testing.T) {
	// A 320x180 capture: every step has the same size, so congestion steps
	// the frame rate in place and, 5 s later, asks for a new CameraStart.
	o := small320(Config{})
	rec := &upRec{}
	o.Open = rec.open
	s := NewSender(o, 0)
	now, seq := 0.0, 0
	var got *RateState
	for i := 0; i < 40*30 && got == nil; i++ {
		if i%30 == 0 {
			s.SetLink(40, 0.2)
		}
		pump(t, s, &now, 1, &seq)
		if r, ok := s.TakeRescale(); ok {
			got = &r
		}
	}
	if got == nil || got.Fps >= 30 {
		t.Fatalf("no re-declare: %+v", got)
	}
	if _, ok := s.TakeRescale(); ok {
		t.Fatal("TakeRescale reported twice")
	}
	// A size step asks at once (720p ladder: 720p24 -> 540p30).
	s2 := NewSender(SenderOptions{ShareID: 1, Ladder: Ladder(1280, 720, QualityAuto, testCfg), TemporalLayers: 3, Config: testCfg, Open: (&upRec{}).open}, 0)
	for i := 0; i < 60; i++ {
		s2.SetLink(40, 0.2)
		o := s2.Frame(float64(i)*1000+1000, 0)
		pendingRescale := s2.rescale != nil
		if r, ok := s2.TakeRescale(); ok {
			if r.Scale != 2 {
				t.Fatalf("rescale to %d", r.Scale)
			}
			// No frame is ordered while a rescale waits to be taken.
			if !pendingRescale || o.Encode != 0 {
				t.Fatal("frame ordered while a rescale is pending")
			}
			return
		}
	}
	t.Fatal("no size step")
}

func TestSenderSimulcastOrders(t *testing.T) {
	s := NewSender(SenderOptions{ShareID: 1, Ladder: Ladder(1280, 720, QualityAuto, testCfg), TemporalLayers: 3, Config: testCfg, Open: (&upRec{}).open}, 0)
	o := s.Frame(0, 0)
	if len(o.Layers) != 2 || o.Layers[0].Width != 1280 || o.Layers[1].Width != 640 || o.Encode != 2 || o.TemporalLayers != 3 || o.Fps != 30 {
		t.Fatalf("order %+v", o)
	}
	if o.Layers[0].Bitrate != round(1_500_000*EncodeHeadroom) || o.Layers[1].Bitrate != round(500_000*EncodeHeadroom) {
		t.Fatalf("bitrates %+v", o.Layers)
	}
	if !o.Layers[0].Keyframe || !o.Layers[1].Keyframe {
		t.Fatal("first frame not a keyframe on both layers")
	}
	// Gate pacing: a frame earlier than 85% of the interval is not taken.
	if o := s.Frame(10, 0); o.Encode != 0 {
		t.Fatalf("frame 10 ms later taken: %+v", o)
	}
	// Timestamps never repeat.
	a := s.Frame(40, 5)
	b := s.Frame(80, 5)
	if a.Encode > 0 && b.Encode > 0 && b.TsUs <= a.TsUs {
		t.Fatalf("ts %d then %d", a.TsUs, b.TsUs)
	}
	s.Close()
	if o := s.Frame(200, 0); o.Encode != 0 || len(o.Layers) != 0 {
		t.Fatalf("closed sender ordered %+v", o)
	}
}
