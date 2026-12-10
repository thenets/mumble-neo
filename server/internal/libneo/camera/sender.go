package camera

import (
	"errors"
	"fmt"
	"math"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Sender is web/src/video/encoder.ts's ShareEncoder with the camera policy,
// minus the codec: the host encodes, the Sender decides. One Sender per
// CameraStart (share id). Per captured frame:
//
//	Frame(now, ts) -> Order: which layers encode it, which as a keyframe,
//	                  and the encoder configuration (sizes, bitrates, fps)
//	host encodes   -> Submit(order.Frame, layer, key, temporal, bytes)
//	               -> validated (vp9, as the server does), framed on the
//	                  layer's current 0x05 stream (one GOP per stream)
//
// What it keeps from encoder.ts, with the same numbers:
//
//   - Drop, never queue: a layer skips a frame (before encoding, so the
//     bitstream stays intact) when its encoder still has more than one frame
//     pending, when its GOP stream's byte budget is used up, or when the
//     mirrored server bucket cannot afford it (the small layer first served,
//     the top layer spending only what leaves the small one a quarter
//     second of frames).
//   - Keyframes: every 4 s on the top layer, every 2 s on the small one; on
//     KeyframeRequest and after a failed stream, at most once a second per
//     layer. A keyframe the bucket cannot afford waits (the GOP goes on with
//     deltas); a requested one that fits the bucket is banked by the deltas
//     (a growing part, the whole keyframe after 1.5 s); after 2 s the deltas
//     only spend what the bucket holds beyond the keyframe.
//   - One GOP per stream: a keyframe opens a new 0x05 stream; the previous
//     one is finished (FIN), or reset (superseded) when a good part of it is
//     still unsent; never more than two open per layer.
//   - Overshoot correction: each layer's output over 2 s, scaled to every
//     slot offered, against its target; the configured bitrate is scaled by
//     sqrt(target/actual) (at least 0.3), relaxing 5% a step back to 1.
//   - The rate controller (rate.go) once a second on the backlog in the
//     streams, budget drops, the Pong's RTT and loss; a 0x14 reset of our
//     own stream cuts both layers. The top layer is paused when the bucket
//     lets through under a third of its frames.
//   - A frame rate changed in place is re-declared (a new CameraStart) once
//     it has held 5 s; a size step at once (Rescale).
//
// Pacing differs: the web camera runs a timer frame clock; capture threads
// push frames, so the Sender gates them (encoder.ts 'gate' pacing): a frame
// is taken up to 15% early and moves the next due time a whole interval on,
// so the rate never exceeds the step's.
//
// Not safe for concurrent use: libneo serialises calls.

const (
	// KeyIntervalTopMs / KeyIntervalSmallMs: periodic keyframes
	// (engine/camera.ts CAMERA_KEY_INTERVALS).
	KeyIntervalTopMs   = 4000
	KeyIntervalSmallMs = 2000
	// MinKeyframeGapMs: requested keyframes at most this often per layer.
	MinKeyframeGapMs = 1000
	// RedeclareMs: a frame rate changed in place is declared after this.
	RedeclareMs = 5000
	keyWaitMs   = 2000
	requestBank = 1500
	// minConfiguredBitrate: the least an encoder is configured with.
	minConfiguredBitrate = 50_000
	// pendingTTL: a frame ordered and never submitted is forgotten.
	pendingTTL = 1000
)

// UpStream is one c->s 0x05 stream as the sender needs it (the web's
// VideoSendStream): writes never block, and the bytes the transport has not
// taken yet are visible.
type UpStream interface {
	// Write queues bytes; false when the stream has failed.
	Write(b []byte) bool
	// DesiredSize is the budget minus the bytes not taken yet; ok false
	// when the stream has failed.
	DesiredSize() (n int, ok bool)
	// Buffered is the bytes queued and not taken yet.
	Buffered() int
	// Finish ends the stream (FIN) after what is queued.
	Finish()
	// Reset resets it with a video reset code.
	Reset(code uint32)
	// PeerCode is the code the server stopped it with, once known.
	PeerCode() (uint32, bool)
}

// SenderOptions configure a Sender.
type SenderOptions struct {
	ShareID uint32
	// Ladder and Index: the ladder this CameraStart's step belongs to.
	Ladder []Step
	Index  int
	// TemporalLayers declared (1 or 3; 2 allowed).
	TemporalLayers int
	// Rate: the state the previous Sender left (nil: start at the ceiling).
	Rate *RateState
	// Config: ServerConfig.camera (MaxBitrate and MaxFrameBytes for the
	// bucket and the frame limit).
	Config Config
	// Open opens a 0x05 stream whose first bytes are header (kind byte
	// included); nil when not connected.
	Open func(header []byte, budget int) UpStream
	// FrameBase: the first frame token; ConfigGenBase: the first config
	// generation (both continue the previous Sender's, so a token or
	// generation never repeats).
	FrameBase, ConfigGenBase uint32
}

type gop struct {
	stream   UpStream
	startUs  int64
	keyBytes int
	noted    bool
	checker  vp9.GOP
}

type pending struct {
	frame uint32
	cost  float64
	at    float64
	tsUs  int64
}

type layer struct {
	index, width, height int
	keyIntervalMs        float64
	cur, prev, failed    *gop
	gopSeq               uint32
	needKey              bool
	lastKeyAt            float64
	paused               bool
	bitrate              int
	configured           int // the bitrate the host was last told
	secFrames, secBytes  int
	lastFps, lastBitrate float64
	c                    LayerCounters
	encodeMs             float64
	avgDelta, avgKey     float64
	pending              []pending
	correction           float64
	winBytes             int
	winFrames, winOff    int
	winSkips             int
	winStart             float64
	keyWaitSince         float64
	keyWaiting           bool
}

// LayerCounters count since the Sender started.
type LayerCounters struct {
	Keyframes, FramesEncoded, Dropped, Gops, BucketSkips, BandwidthResets, QueueDrops, Invalid int
}

// LayerOrder is one layer of an Order.
type LayerOrder struct {
	Width, Height int
	// Bitrate: what to configure the encoder with now (bits/s).
	Bitrate int
	// Encode this frame on this layer; as a keyframe.
	Encode, Keyframe bool
	// Paused: nothing is encoded on it until it resumes (with a keyframe).
	Paused bool
}

// Order is what Frame decides.
type Order struct {
	Frame          uint32
	TsUs           int64
	ShareID        uint32
	Fps            int
	TemporalLayers int
	ConfigGen      uint32
	Layers         []LayerOrder
	// Encode is how many layers encode this frame (0: skip it).
	Encode int
}

// Submit outcomes.
var (
	// ErrStale: the frame token is from an earlier Sender (a restart) or was
	// forgotten; nothing was sent.
	ErrStale = errors.New("camera: stale frame")
	// ErrDropped: not sent (the stream failed, or the layer is paused);
	// the next frame of the layer is a keyframe when the GOP broke.
	ErrDropped = errors.New("camera: frame dropped")
)

// Sender is one live camera's send side.
type Sender struct {
	o             SenderOptions
	shareID       uint32
	width, height int
	temporal      int
	layers        []*layer
	rc            *RateController
	declaredFps   int
	fpsOffSince   float64
	fpsOff        bool
	redeclared    bool
	bucket        *Bucket
	maxFrameBytes int
	nextDue       float64
	lastTsUs      int64
	closed        bool
	budgetDrops   int
	secSlots      int
	statsAt       float64
	lastFps       float64
	link          LinkSample
	haveLink      bool
	lastBacklog   float64
	superseded    int
	slots         int
	frameSeq      uint32
	configGen     uint32
	configFps     int
	rescale       *RateState
	started       bool
}

// NewSender makes the Sender of one CameraStart at now (ms).
func NewSender(o SenderOptions, now float64) *Sender {
	ladder := o.Ladder
	idx := max(0, min(len(ladder)-1, o.Index))
	step := ladder[idx]
	plan := step.Layers
	if len(plan) == 0 {
		plan = []LayerPlan{{step.Width, step.Height, orDefault(o.Config.MaxBitrate, DefaultConfig.MaxBitrate)}}
	}
	if len(plan) > 2 {
		plan = plan[:2]
	}
	s := &Sender{
		o:             o,
		shareID:       o.ShareID,
		width:         step.Width,
		height:        step.Height,
		temporal:      max(1, min(wire.MaxVideoTemporalLayers, o.TemporalLayers)),
		rc:            NewRateController(ladder, idx, o.Rate),
		declaredFps:   step.Fps,
		maxFrameBytes: FrameLimit(o.Config.MaxFrameBytes),
		nextDue:       math.Inf(-1),
		lastTsUs:      -1,
		statsAt:       now,
		frameSeq:      o.FrameBase,
		configGen:     o.ConfigGenBase,
	}
	simulcast := len(plan) > 1
	for i, l := range plan {
		ki := float64(KeyIntervalTopMs)
		if simulcast && i > 0 {
			ki = KeyIntervalSmallMs
		}
		s.layers = append(s.layers, &layer{
			index: i, width: l.Width, height: l.Height, keyIntervalMs: ki,
			bitrate: round(float64(l.Bitrate) * EncodeHeadroom), needKey: true,
			lastKeyAt: math.Inf(-1), correction: 1, winStart: now,
		})
	}
	if o.Config.MaxBitrate > 0 {
		s.bucket = NewBucket(o.Config.MaxBitrate, orDefault(o.Config.MaxFrameBytes, DefaultMaxFrameBytes), 0.95, 0.75)
	}
	s.applyRate()
	s.reconfigure()
	return s
}

// ShareID is the camera's id.
func (s *Sender) ShareID() uint32 { return s.shareID }

// Rate is the controller's state (what a restart starts from).
func (s *Sender) Rate() RateState { return s.rc.State }

// Step is the ladder step the controller runs now.
func (s *Sender) Step() int { return s.rc.Index() }

// LastToken and ConfigGen are the next Sender's FrameBase and
// ConfigGenBase.
func (s *Sender) LastToken() uint32 { return s.frameSeq }
func (s *Sender) ConfigGen() uint32 { return s.configGen }

// TakeRescale reports (once) that the camera must start again with this
// rate state: a size step, or a frame rate changed in place that held.
func (s *Sender) TakeRescale() (RateState, bool) {
	if s.rescale == nil {
		return RateState{}, false
	}
	r := *s.rescale
	s.rescale = nil
	return r, true
}

// SetLink is the last Pong: QUIC RTT (ms) and datagram loss (0..1; < 0
// unknown).
func (s *Sender) SetLink(rttMs, loss float64) {
	s.link = LinkSample{RttMs: rttMs}
	if loss >= 0 {
		s.link.Loss = loss
	}
	s.haveLink = true
}

// RequestKeyframe: the next frame of that layer (every layer when < 0) is a
// keyframe, rate limited (KeyframeRequest).
func (s *Sender) RequestKeyframe(layer int) {
	for _, l := range s.layers {
		if layer < 0 || l.index == layer {
			l.needKey = true
		}
	}
}

func (s *Sender) applyRate() {
	st := s.rc.State
	l0 := s.layers[0]
	l0.bitrate = st.Bitrate
	if len(s.layers) > 1 && st.Small > 0 {
		s.layers[1].bitrate = st.Small
	}
	pause := st.Paused
	if pause && !l0.paused {
		l0.paused = true
		s.endGop(l0)
		if l0.prev != nil {
			if _, ok := l0.prev.stream.DesiredSize(); ok && l0.prev.stream.Buffered() > 0 {
				l0.prev.stream.Reset(wire.VideoResetSuperseded)
				s.superseded++
			}
		}
		l0.prev = nil
	} else if !pause && l0.paused {
		l0.paused = false
		l0.needKey = true
		l0.lastKeyAt = math.Inf(-1)
	}
}

// budget is a layer's stream byte budget: about 0.4 s at its target, at
// least 2.5 average frames and 96 KiB, at most 4 MiB.
func (s *Sender) budget(l *layer) int {
	frame := float64(l.bitrate) / float64(max(1, s.rc.State.Fps)) / 8
	return min(4<<20, max(96<<10, round(float64(l.bitrate)*0.4/8), round(frame*2.5)))
}

func room(g *gop) int {
	n, _ := g.stream.DesiredSize()
	return n + g.keyBytes
}

func (s *Sender) expected(l *layer) (delta, key float64) {
	delta = l.avgDelta
	if delta == 0 {
		delta = float64(l.bitrate)*l.correction/float64(max(1, s.rc.State.Fps))/8 + FrameOverhead
	}
	key = l.avgKey
	if key == 0 {
		key = math.Max(delta*6, float64(l.bitrate)*l.correction*0.25/8)
	}
	return
}

func streamOK(g *gop) bool {
	if g == nil {
		return false
	}
	_, ok := g.stream.DesiredSize()
	return ok
}

// decide is encoder.ts decide(): whether layer l takes this frame, and as
// a keyframe; ok false when it skips it (counted).
func (s *Sender) decide(l *layer, now, avail float64) (key bool, cost float64, ok bool) {
	l.winOff++
	if len(l.pending) > 1 {
		// The encoder is not keeping up (CPU).
		l.c.QueueDrops++
		return s.drop(l)
	}
	sok := streamOK(l.cur)
	if !sok {
		s.noteFailed(l)
		l.needKey = true
	}
	wantKey := l.needKey || now-l.lastKeyAt >= l.keyIntervalMs
	key = wantKey && (now-l.lastKeyAt >= MinKeyframeGapMs || math.IsInf(l.lastKeyAt, -1))
	expDelta, expKey := s.expected(l)
	bank := 0.0
	if key && expKey > avail {
		if !l.keyWaiting {
			l.keyWaitSince, l.keyWaiting = now, true
		}
		key = false
		if !sok {
			return s.skip(l)
		}
		b := s.bucket
		waited := now - l.keyWaitSince
		small := len(s.layers) > 1 && l.index == len(s.layers)-1
		fits := l.needKey && !small && b != nil && expKey+(b.Level(now)-avail)+expDelta <= b.Capacity
		if fits && waited < requestBank {
			bank = expKey * waited / requestBank
		} else if (fits || waited >= keyWaitMs) && b != nil && expDelta > avail-expKey && b.Level(now) < b.Capacity-expDelta {
			return s.skip(l)
		}
	}
	if key {
		l.keyWaiting = false
	}
	if !key {
		if !sok {
			return s.drop(l)
		}
		if room(l.cur) <= 0 {
			s.budgetDrops++
			return s.drop(l)
		}
		if expDelta > avail-bank {
			return s.skip(l)
		}
	}
	if key {
		return true, expKey, true
	}
	return false, expDelta, true
}

func (s *Sender) skip(l *layer) (bool, float64, bool) {
	l.c.BucketSkips++
	return s.drop(l)
}

func (s *Sender) drop(l *layer) (bool, float64, bool) {
	l.c.Dropped++
	return false, 0, false
}

// noteFailed: a 0x14 reset of our own stream is a hard signal.
func (s *Sender) noteFailed(l *layer) {
	g := l.failed
	if l.cur != nil && !streamOK(l.cur) {
		g = l.cur
	}
	if g == nil || g.noted {
		return
	}
	code, ok := g.stream.PeerCode()
	if !ok {
		return
	}
	g.noted = true
	if code != wire.VideoResetBandwidth {
		return
	}
	l.c.BandwidthResets++
	s.rc.Cut()
	for _, x := range s.layers {
		x.correction = math.Max(0.3, x.correction*0.8)
	}
	s.applyRate()
	s.reconfigure()
}

// Frame decides about one captured frame at now (ms), stamped captureUs
// (µs, the capture's monotonic time; 0: now). The Order is always filled
// with the current configuration; Order.Encode is 0 when no layer takes
// this frame.
func (s *Sender) Frame(now float64, captureUs int64) Order {
	s.tick(now)
	o := s.order()
	if s.closed || s.rescale != nil {
		return o
	}
	interval := 1000 / float64(max(1, s.rc.State.Fps))
	if now < s.nextDue-interval*0.15 {
		return o
	}
	for _, l := range s.layers {
		l.expire(now)
	}
	avail := math.Inf(1)
	if s.bucket != nil {
		avail = s.bucket.Level(now)
		for _, l := range s.layers {
			for _, p := range l.pending {
				avail -= p.cost
			}
		}
	}
	type take struct {
		l    *layer
		key  bool
		cost float64
	}
	var takes []take
	reserve := 0.0
	for i := len(s.layers) - 1; i >= 0; i-- {
		l := s.layers[i]
		if l.paused {
			continue
		}
		expDelta, _ := s.expected(l)
		key, cost, ok := s.decide(l, now, avail-reserve)
		reserve += expDelta * math.Max(1, float64(s.rc.State.Fps)/4)
		if ok {
			takes = append(takes, take{l, key, cost})
			avail -= cost
		}
	}
	if len(takes) == 0 {
		return o
	}
	if math.IsInf(s.nextDue, -1) {
		s.nextDue = now + interval
	} else {
		s.nextDue = math.Max(s.nextDue+interval, now+interval/2)
	}
	ts := captureUs
	if ts <= 0 {
		ts = int64(math.Round(now * 1000))
	}
	ts = max(s.lastTsUs+1, ts)
	s.lastTsUs = ts
	s.slots++
	s.secSlots++
	s.frameSeq++
	o.Frame, o.TsUs = s.frameSeq, ts
	for _, t := range takes {
		t.l.pending = append(t.l.pending, pending{frame: s.frameSeq, cost: t.cost, at: now, tsUs: ts})
		if t.key {
			t.l.needKey = false
			t.l.lastKeyAt = now
		}
		lo := &o.Layers[t.l.index]
		lo.Encode, lo.Keyframe = true, t.key
		o.Encode++
	}
	return o
}

func (l *layer) expire(now float64) {
	if len(l.pending) > 0 && now-l.pending[0].at > pendingTTL {
		kept := l.pending[:0]
		for _, p := range l.pending {
			if now-p.at <= pendingTTL {
				kept = append(kept, p)
			}
		}
		l.pending = kept
	}
}

func (s *Sender) order() Order {
	o := Order{ShareID: s.shareID, Fps: s.configFps, TemporalLayers: s.temporal, ConfigGen: s.configGen}
	if s.closed {
		return o
	}
	for _, l := range s.layers {
		o.Layers = append(o.Layers, LayerOrder{Width: l.width, Height: l.height, Bitrate: l.configured, Paused: l.paused})
	}
	return o
}

// configured is what a layer's encoder is configured with: its target
// times the overshoot correction.
func (s *Sender) configuredBitrate(l *layer) int {
	return max(minConfiguredBitrate, round(float64(l.bitrate)*l.correction))
}

// reconfigure moves the configuration generation on when a layer's
// configured bitrate or the frame rate changed.
func (s *Sender) reconfigure() {
	changed := s.configFps != s.rc.State.Fps
	s.configFps = s.rc.State.Fps
	for _, l := range s.layers {
		if b := s.configuredBitrate(l); b != l.configured {
			l.configured = b
			changed = true
		}
	}
	if changed || !s.started {
		s.started = true
		s.configGen++
	}
}

// SubmitFlags tell how an ordered frame came out of the encoder.
type SubmitFlags uint8

const (
	// SubmitKeyframe: the encoder output is a keyframe.
	SubmitKeyframe SubmitFlags = 0x1
	// SubmitSkipped: the encoder produced nothing for this frame and its
	// bitstream is intact (rate control dropped it).
	SubmitSkipped SubmitFlags = 0x2
	// SubmitFailed: the encoder failed; the next frame of the layer must be
	// a keyframe (the host re-creates the encoder).
	SubmitFailed SubmitFlags = 0x4
)

// Submit hands over the encoded frame ordered as token on layer at now.
func (s *Sender) Submit(now float64, token uint32, layerIdx int, flags SubmitFlags, temporal uint8, data []byte) error {
	if s.closed || layerIdx < 0 || layerIdx >= len(s.layers) || token <= s.o.FrameBase || token > s.frameSeq {
		return ErrStale
	}
	l := s.layers[layerIdx]
	pi := -1
	for i, p := range l.pending {
		if p.frame == token {
			pi = i
			break
		}
	}
	if pi < 0 || now-l.pending[pi].at > pendingTTL {
		return ErrStale
	}
	p := l.pending[pi]
	// Older ones that never came out are forgotten (the encoder dropped them).
	l.pending = append(l.pending[:0], l.pending[pi+1:]...)
	ms := now - p.at
	if l.encodeMs == 0 {
		l.encodeMs = ms
	} else {
		l.encodeMs = l.encodeMs*0.9 + ms*0.1
	}
	switch {
	case flags&SubmitFailed != 0:
		l.needKey = true
		l.lastKeyAt = math.Inf(-1)
		s.lost(l)
		return nil
	case flags&SubmitSkipped != 0:
		return nil
	}
	key := flags&SubmitKeyframe != 0
	cost := len(data) + FrameOverhead
	if key {
		if l.avgKey == 0 {
			l.avgKey = float64(cost)
		} else {
			l.avgKey = l.avgKey*0.5 + float64(cost)*0.5
		}
	} else if l.avgDelta == 0 {
		l.avgDelta = float64(cost)
	} else {
		l.avgDelta = l.avgDelta*0.9 + float64(cost)*0.1
	}
	if key {
		temporal = 0
	}
	if len(data) == 0 || len(data) > s.maxFrameBytes || int(temporal) >= s.temporal {
		s.lost(l)
		l.lastKeyAt = math.Inf(-1)
		if len(data) > s.maxFrameBytes {
			return fmt.Errorf("%w: frame of %d bytes is over the limit (%d)", ErrDropped, len(data), s.maxFrameBytes)
		}
		return fmt.Errorf("camera: invalid frame (temporal id %d of %d, %d bytes)", temporal, s.temporal, len(data))
	}
	if l.paused {
		return ErrDropped
	}
	cfg := vp9.Config{Width: l.width, Height: l.height, TemporalLayers: s.temporal}
	if key {
		var chk vp9.GOP
		if _, err := chk.Check(true, 0, data, cfg); err != nil {
			l.c.Invalid++
			s.lost(l)
			// The keyframe never went out: the next one is not throttled.
			l.lastKeyAt = math.Inf(-1)
			return err
		}
		s.startGop(l, p.tsUs)
		if l.cur != nil {
			l.cur.checker = chk
		}
	}
	g := l.cur
	if g == nil {
		l.c.Dropped++
		l.needKey = true
		return ErrDropped
	}
	if !key {
		if _, err := g.checker.Check(false, temporal, data, cfg); err != nil {
			l.c.Invalid++
			s.lost(l)
			return err
		}
	}
	tsUs := max(0, p.tsUs-g.startUs)
	b := wire.AppendVideoFrame(make([]byte, 0, len(data)+wire.VideoFrameHeaderMax), wire.VideoFrame{
		Keyframe: key, Temporal: temporal, TS: uint32(min(tsUs, math.MaxUint32)), Data: data,
	})
	if !g.stream.Write(b) {
		s.noteFailed(l)
		s.lost(l)
		return ErrDropped
	}
	if s.bucket != nil {
		s.bucket.Take(cost, now)
	}
	l.winBytes += cost
	l.winFrames++
	if key {
		g.keyBytes = len(b)
		l.c.Keyframes++
	}
	l.c.FramesEncoded++
	l.secFrames++
	l.secBytes += len(b)
	if tsUs > 0xf0000000 {
		l.needKey = true
	}
	return nil
}

// lost: the GOP of layer l is broken from here on: FIN it, the next frame
// is a keyframe.
func (s *Sender) lost(l *layer) {
	l.c.Dropped++
	if l.cur != nil && !streamOK(l.cur) {
		l.failed = l.cur
	}
	s.endGop(l)
	l.needKey = true
}

func (s *Sender) startGop(l *layer, startUs int64) {
	behind := s.budget(l) / 4
	old := l.cur
	if l.prev != nil {
		if l.prev.stream.Buffered() > 0 {
			l.prev.stream.Reset(wire.VideoResetSuperseded)
			s.superseded++
		}
		l.prev = nil
	}
	if old != nil {
		if _, ok := old.stream.DesiredSize(); ok && old.stream.Buffered() > behind {
			old.stream.Reset(wire.VideoResetSuperseded)
			s.superseded++
		} else {
			old.stream.Finish()
			l.prev = old
		}
	}
	l.cur = nil
	l.gopSeq++
	if s.o.Open == nil {
		return
	}
	hdr := append([]byte{byte(wire.StreamCameraUp)}, wire.AppendVideoUpHeader(nil, wire.VideoHeader{ShareID: s.shareID, Layer: uint8(l.index), GOP: l.gopSeq})...)
	if st := s.o.Open(hdr, s.budget(l)); st != nil {
		l.cur = &gop{stream: st, startUs: startUs}
		l.c.Gops++
	}
}

func (s *Sender) endGop(l *layer) {
	g := l.cur
	l.cur = nil
	if g != nil {
		g.stream.Finish()
	}
}

func (s *Sender) activeBitrate() float64 {
	b := 0
	for _, l := range s.layers {
		if !l.paused {
			b += l.bitrate
		}
	}
	return float64(max(1, b))
}

// tick: once a second, stats and rate control.
func (s *Sender) tick(now float64) {
	dt := now - s.statsAt
	if dt < 1000 || s.closed {
		return
	}
	for _, l := range s.layers {
		l.lastFps = float64(l.secFrames) * 1000 / dt
		l.lastBitrate = float64(l.secBytes) * 8000 / dt
		l.secFrames, l.secBytes = 0, 0
	}
	s.lastFps = float64(s.secSlots) * 1000 / dt
	s.secSlots = 0
	s.statsAt = now
	corrected, starved := false, false
	for _, l := range s.layers {
		changed, share, has := s.correct(l, now)
		corrected = corrected || changed
		if l.index == 0 && len(s.layers) > 1 && has && share < 1.0/3 {
			starved = true
		}
	}
	if starved && s.rc.PauseTop(now) {
		s.applyRate()
		corrected = true
	}
	queued := 0
	for _, l := range s.layers {
		for _, g := range []*gop{l.prev, l.cur} {
			if streamOK(g) {
				queued += g.stream.Buffered()
			}
		}
	}
	fill := float64(queued) * 8 / s.activeBitrate()
	sample := LinkSample{BudgetDrops: s.budgetDrops, Fill: fill, Growth: fill - s.lastBacklog}
	s.lastBacklog = fill
	if s.haveLink {
		sample.RttMs, sample.Loss = s.link.RttMs, s.link.Loss
	}
	s.budgetDrops = 0
	s.haveLink = false
	switch s.rc.Sample(sample, now) {
	case ChangeRate:
		s.applyRate()
		s.reconfigure()
	case ChangeScale:
		r := s.rc.State
		s.rescale = &r
		return
	default:
		if corrected {
			s.reconfigure()
		}
	}
	s.watchDeclared(now)
}

func (s *Sender) watchDeclared(now float64) {
	if s.redeclared {
		return
	}
	if s.rc.State.Fps == s.declaredFps {
		s.fpsOff = false
		return
	}
	if !s.fpsOff {
		s.fpsOff, s.fpsOffSince = true, now
	}
	if now-s.fpsOffSince < RedeclareMs {
		return
	}
	s.redeclared = true
	r := s.rc.State
	s.rescale = &r
}

// correct is the overshoot loop (encoder.ts correct()).
func (s *Sender) correct(l *layer, now float64) (changed bool, share float64, hasShare bool) {
	span := now - l.winStart
	if span < 2000 {
		return false, 0, false
	}
	winBytes, winFrames, winOff := l.winBytes, l.winFrames, l.winOff
	skips := l.c.BucketSkips - l.winSkips
	l.winSkips = l.c.BucketSkips
	l.winBytes, l.winFrames, l.winOff = 0, 0, 0
	l.winStart = now
	if l.paused || winOff < 10 {
		return false, 0, false
	}
	if skips > 0 {
		share, hasShare = float64(winFrames)/float64(winOff), true
	}
	if winFrames < 5 {
		return false, share, hasShare
	}
	actual := float64(winBytes) * 8000 / span * math.Max(1, float64(winOff)/float64(winFrames))
	before := l.correction
	if actual > float64(l.bitrate)*1.05 {
		l.correction = math.Max(0.3, l.correction*math.Sqrt(float64(l.bitrate)/actual))
	} else {
		l.correction = math.Min(1, l.correction*1.05)
	}
	return math.Abs(l.correction-before) > 0.01, share, hasShare
}

// LayerStats is one layer for stats and tests.
type LayerStats struct {
	Width, Height        int
	Fps, Bitrate         float64
	TargetBitrate        int
	ConfiguredBitrate    int
	Paused               bool
	Correction, EncodeMs float64
	LayerCounters
}

// Stats is the sender's state for the CameraStats event.
type Stats struct {
	Fps, Bitrate      float64
	TargetFps         int
	Step, Steps       int
	Superseded, Slots int
	TemporalLayers    int
	Width, Height     int
	Layers            []LayerStats
}

// Stats is the sender's state at now.
func (s *Sender) Stats(now float64) Stats {
	s.tick(now)
	st := Stats{Fps: s.lastFps, TargetFps: s.rc.State.Fps, Step: s.rc.Index(), Steps: len(s.rc.ladder),
		Superseded: s.superseded, Slots: s.slots, TemporalLayers: s.temporal, Width: s.width, Height: s.height}
	for _, l := range s.layers {
		st.Bitrate += l.lastBitrate
		st.Layers = append(st.Layers, LayerStats{Width: l.width, Height: l.height, Fps: l.lastFps, Bitrate: l.lastBitrate,
			TargetBitrate: l.bitrate, ConfiguredBitrate: l.configured, Paused: l.paused, Correction: l.correction,
			EncodeMs: l.encodeMs, LayerCounters: l.c})
	}
	return st
}

// Close finishes the current GOPs (FIN, resetting nothing).
func (s *Sender) Close() {
	if s.closed {
		return
	}
	s.closed = true
	for _, l := range s.layers {
		l.prev = nil
		s.endGop(l)
		l.pending = nil
	}
}
