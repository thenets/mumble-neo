package video

import (
	"bufio"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// share is the relay's mutable state of one live share, kept across
// snapshots (the snapshot entry points at it).
type share struct {
	r      *Relay
	id     uint32
	sender model.SessionID
	// kind is the share's Kind, st its counters, fpsDecl its declared
	// frame rate (Share.Framerate), maxFrame its largest frame (bytes).
	kind     Kind
	st       *counters
	fpsDecl  int
	maxFrame int
	// layers are fixed for the life of the share: clientLayers client
	// layers, then the transcoded one at tcIndex (-1 when none).
	layers       []Layer
	clientLayers int
	tcIndex      int
	video        *voice.Bucket
	audio        *voice.Bucket

	lastAsk [wire.MaxVideoLayers]syncTime

	mu      sync.Mutex
	lay     []layerState
	strikes []time.Time
	out     bool // struck out (reported once)
	closed  bool
	ups     map[transport.ReceiveStream]int // open 0x04 streams and their layer
	// downGOP is each viewer's last 0x14 gop (kept across forwarders, so a
	// viewer that watches again never sees a gop go back).
	downGOP map[model.SessionID]uint32
	tc      tcState
}

// layerState is one layer's GOP sequence.
type layerState struct {
	// lastGOP is the highest gop a 0x04 header of the layer announced.
	lastGOP uint32
	anyGOP  bool
	// cur is the newest GOP whose keyframe was relayed; only its frames
	// are relayed.
	cur    uint32
	hasCur bool
	// lastFrame is when the layer's last frame was relayed (paused layer
	// detection).
	lastFrame time.Time
	// open counts the layer's open 0x04 streams.
	open int
	// finAt is when the sharer last ended (FIN) the layer's last open
	// stream, zero while one is open: a layer left without a stream is
	// paused once FinPaused has passed, without waiting for PausedAfter.
	finAt time.Time
}

func newShare(r *Relay, id uint32, sender model.SessionID, layers []Layer, videoBits, audioBits, maxFrame uint32) *share {
	// The burst is a second, or one largest frame when that is more: a
	// keyframe the server accepts must fit the bucket.
	window := BucketWindow
	if bytesPerSec := int64(videoBits) / 8; bytesPerSec > 0 {
		window = max(window, time.Duration(int64(maxFrame)+wire.VideoFrameHeaderMax)*time.Second/time.Duration(bytesPerSec)+time.Millisecond)
	}
	s := &share{
		r: r, id: id, sender: sender,
		st: &r.stats[KindScreen], maxFrame: int(maxFrame),
		tcIndex: -1,
		video:   voice.NewBucketWindow(videoBits, window),
		audio:   voice.NewBucket(audioBits),
		ups:     map[transport.ReceiveStream]int{},
		downGOP: map[model.SessionID]uint32{},
	}
	// The actor lists the client layers (validated: 1..MaxVideoLayers),
	// then the transcoded one; a transcoded layer without a factory is
	// left out (never targeted).
	for _, l := range layers {
		if l.Transcoded {
			if r.opts.Transcode != nil && s.clientLayers > 0 {
				s.tcIndex = len(s.layers)
				s.layers = append(s.layers, l)
			}
			break
		}
		if s.clientLayers < wire.MaxVideoLayers {
			s.layers = append(s.layers, l)
			s.clientLayers++
		}
	}
	s.lay = make([]layerState, len(s.layers))
	// A layer that has not sent yet is not paused before PausedAfter.
	now := time.Now()
	for i := range s.lay {
		s.lay[i].lastFrame = now
	}
	return s
}

// setKind makes a new share one of kind k declared at fps frames/s (before
// it is published).
func (s *share) setKind(k Kind, fps int) {
	s.kind, s.st, s.fpsDecl = k, &s.r.stats[k], fps
}

// close ends the share: its open 0x04 streams are stopped with 0x13 and
// its transcoder stops.
func (s *share) close() {
	s.mu.Lock()
	s.closed = true
	ups := s.ups
	s.ups = nil
	t := s.tcTake()
	s.mu.Unlock()
	for rs := range ups {
		rs.CancelRead(transport.StreamErrorCode(wire.VideoResetEnded))
	}
	s.tcClose(t)
}

// openGOP registers a new 0x04 stream of layer for gop. invalid: the layer
// is not a client layer or gop does not increase; refused: the layer has
// wire.MaxVideoUpStreams open already; closed: the share ended.
func (s *share) openGOP(layer int, gop uint32, rs transport.ReceiveStream) (invalid, refused, closed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, false, true
	}
	if layer >= s.clientLayers {
		return true, false, false
	}
	ls := &s.lay[layer]
	if ls.open >= wire.MaxVideoUpStreams {
		return false, true, false
	}
	if ls.anyGOP && gop <= ls.lastGOP {
		return true, false, false
	}
	ls.lastGOP, ls.anyGOP = gop, true
	ls.open++
	ls.finAt = time.Time{}
	s.ups[rs] = layer
	return false, false, false
}

// strike records an invalid GOP and reports a strike-out once.
func (s *share) strike(now time.Time) {
	s.mu.Lock()
	kept := s.strikes[:0]
	for _, t := range s.strikes {
		if now.Sub(t) < StrikeWindow {
			kept = append(kept, t)
		}
	}
	s.strikes = append(kept, now)
	report := len(s.strikes) >= StrikeLimit && !s.out && !s.closed
	if report {
		s.out = true
	}
	s.mu.Unlock()
	if report {
		s.r.struckOut(s.id)
	}
}

// FinPaused: a client layer whose last stream ended with FIN and no new one
// opened for this long is paused (before PausedAfter).
const FinPaused = 300 * time.Millisecond

// active has a bit per client layer that relayed a frame within
// Tuning.PausedAfter and still has a stream (see FinPaused). Callers hold
// s.mu.
func (s *share) active(now time.Time) uint8 {
	var a uint8
	for i := 0; i < s.clientLayers; i++ {
		ls := &s.lay[i]
		// A layer whose sharer finished its stream and opened no next one
		// (the web client pausing layer 0 under congestion or the cap) is
		// paused at once; a GOP boundary leaves no stream for a moment only.
		if ls.open == 0 && !ls.finAt.IsZero() && now.Sub(ls.finAt) >= FinPaused {
			continue
		}
		if t := ls.lastFrame; !t.IsZero() && now.Sub(t) < s.r.tun.PausedAfter {
			a |= bit(i)
		}
	}
	return a
}

// relay fans one validated frame of a layer's gop out to the viewers and,
// when the layer is the transcoder's source, to the transcoder. Pushes
// never block; holding s.mu keeps the frames of the share's streams in one
// order for every viewer.
func (s *share) relay(fwd []*forwarder, layer int, gop uint32, f wire.VideoFrame) {
	now := time.Now()
	s.mu.Lock()
	ls := &s.lay[layer]
	if f.Keyframe {
		if ls.hasCur && gop < ls.cur {
			s.mu.Unlock()
			return // an older GOP that started after a newer one
		}
		ls.cur, ls.hasCur = gop, true
	} else if !ls.hasCur || gop != ls.cur {
		s.mu.Unlock()
		return // the rest of a superseded GOP
	}
	ls.lastFrame = now
	active := s.active(now)
	it := item{layer: layer, gop: gop, frame: f, enq: now}
	var keys uint8
	var changes []*forwarder
	for _, w := range fwd {
		a := w.push(it, active)
		keys |= a.keyframes
		if a.tc != 0 {
			changes = append(changes, w)
		}
	}
	s.st.forwarded.Add(uint64(len(fwd)))
	feed, restart := s.tcFeed(layer, f, now)
	s.mu.Unlock()
	if feed != nil {
		feed.Push(f)
	}
	if restart {
		s.tcRestart()
	}
	s.applyMany(changes, keys)
}

// endGOP unregisters rs; when gop is the layer's relayed GOP its viewers'
// streams end too: FIN when code is 0, else reset with code.
func (s *share) endGOP(rs transport.ReceiveStream, layer int, gop uint32, code uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.ups[rs]; ok {
		delete(s.ups, rs)
		s.lay[layer].open--
		if s.lay[layer].open == 0 && code == 0 {
			s.lay[layer].finAt = time.Now()
		}
	}
	ls := &s.lay[layer]
	if !ls.hasCur || gop != ls.cur || s.closed {
		return
	}
	e := s.r.snap.Load().byID[s.id]
	if e == nil || e.live != s {
		return
	}
	for _, w := range e.fwd {
		w.push(item{layer: layer, gop: gop, end: true, code: code}, 0)
	}
}

// nextDownGOP is the gop of viewer's next 0x14 stream of this share.
func (s *share) nextDownGOP(viewer model.SessionID) uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.downGOP[viewer] + 1
	s.downGOP[viewer] = n
	return n
}

// ask forwards keyframe wishes (a bit per client layer) to the actor, at
// most every askInterval per layer.
func (s *share) ask(layers uint8) {
	for l := 0; l < s.clientLayers; l++ {
		if layers&bit(l) != 0 && s.lastAsk[l].since(askInterval) {
			s.r.askKeyframe(s.id, l)
		}
	}
}

// apply carries out what one forwarder asked for outside its lock.
func (s *share) apply(f *forwarder, a act) {
	if a.tc != 0 {
		s.applyMany([]*forwarder{f}, a.keyframes)
		return
	}
	s.ask(a.keyframes)
}

// applyMany updates the transcoded layer's viewers from forwarders whose
// need of it changed, then asks for the keyframes in keys.
func (s *share) applyMany(changed []*forwarder, keys uint8) {
	if len(changed) > 0 {
		keys |= s.tcUpdate(changed)
	}
	s.ask(keys)
}

// ServeUp reads one video stream of kind (0x04 KindScreen, 0x05 KindCamera;
// kind byte consumed) from session from until it ends, validating and
// relaying its GOP. The session layer enforces the capability and a bound
// on open streams; the per-layer bound (wire.MaxVideoUpStreams) is checked
// here once the header names the layer (reset with
// transport.StreamCodeRefused). A frame or header that fails any check
// (including a layer that is not a client layer) resets the stream with
// 0x10 and is a strike; a stream for a share that is not from's live share
// of that kind is reset with 0x13; going over max_bitrate resets it with
// 0x14.
func (r *Relay) ServeUp(from model.SessionID, kind Kind, rs transport.ReceiveStream) {
	reset := func(code uint32) { rs.CancelRead(transport.StreamErrorCode(code)) }
	if kind >= NumKinds {
		reset(wire.VideoResetEnded)
		return
	}
	st := &r.stats[kind]
	_ = rs.SetReadDeadline(time.Now().Add(headerTimeout))
	br := bufio.NewReaderSize(rs, 16<<10)
	h, err := wire.ReadVideoUpHeader(br)
	snap := r.snap.Load()
	e := snap.bySender[senderKey{from, kind}]
	if err != nil {
		reset(wire.VideoResetInvalid)
		if e != nil && errors.Is(err, io.ErrUnexpectedEOF) {
			st.invalid.Add(1)
			e.live.strike(time.Now())
		}
		return
	}
	if e == nil || e.ID != h.ShareID {
		st.wrongShare.Add(1)
		reset(wire.VideoResetEnded)
		return
	}
	sh := e.live
	layer := int(h.Layer)
	invalidHdr, refused, closed := sh.openGOP(layer, h.GOP, rs)
	switch {
	case closed:
		st.wrongShare.Add(1)
		reset(wire.VideoResetEnded)
		return
	case refused:
		rs.CancelRead(transport.StreamCodeRefused)
		return
	case invalidHdr:
		st.invalid.Add(1)
		reset(wire.VideoResetInvalid)
		sh.strike(time.Now())
		return
	}
	// A GOP stream may idle as long as the sharer's screen does: no read
	// deadline from here on. close() stops it when the share ends.
	_ = rs.SetReadDeadline(time.Time{})
	invalid := func() {
		st.invalid.Add(1)
		reset(wire.VideoResetInvalid)
		sh.endGOP(rs, layer, h.GOP, wire.VideoResetInvalid)
		sh.strike(time.Now())
	}
	cfg := sh.layers[layer].Config
	var g vp9.GOP
	for {
		f, err := wire.ReadVideoFrame(br, nil, sh.maxFrame)
		switch {
		case err == nil:
		case errors.Is(err, io.EOF):
			sh.endGOP(rs, layer, h.GOP, 0)
			return
		case errors.Is(err, wire.ErrVideoFrameSize), errors.Is(err, wire.ErrVideoFlags), errors.Is(err, io.ErrUnexpectedEOF):
			invalid()
			return
		default:
			// Reset by the sharer, the share ended, or the session is gone.
			sh.endGOP(rs, layer, h.GOP, wire.VideoResetSuperseded)
			return
		}
		cur := r.snap.Load().byID[h.ShareID]
		if cur == nil || cur.live != sh {
			reset(wire.VideoResetEnded)
			sh.endGOP(rs, layer, h.GOP, wire.VideoResetEnded)
			return
		}
		if _, err := g.Check(f.Keyframe, f.Temporal, f.Data, cfg); err != nil {
			invalid()
			return
		}
		if !sh.video.Allow(len(f.Data)+wire.VideoFrameHeaderMax, time.Now()) {
			st.overBandwidth.Add(1)
			reset(wire.VideoResetBandwidth)
			sh.endGOP(rs, layer, h.GOP, wire.VideoResetBandwidth)
			return
		}
		st.frames.Add(1)
		sh.relay(cur.fwd, layer, h.GOP, f)
	}
}

// syncTime is a rate gate on the monotonic clock.
type syncTime struct {
	mu   sync.Mutex
	last time.Time
}

// since reports whether d passed since the last true answer (and records
// now if so).
func (t *syncTime) since(d time.Duration) bool {
	now := time.Now()
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.last.IsZero() && now.Sub(t.last) < d {
		return false
	}
	t.last = now
	return true
}
