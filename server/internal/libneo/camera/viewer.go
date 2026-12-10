package camera

import (
	"errors"
	"math"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Viewer is the decoder-free half of web/src/video/viewers.ts's
// ShareManager for one watched video (a camera; the same rules hold for a
// screen share's 0x14 streams, so a screen share viewer can reuse it):
//
//		s->c stream -> header (sender, share id, layer, gop) -> frames
//		  -> vp9.GOP (the server's validator, against the layer's declared
//		     size and temporal layer count) -> ordered frames for the host's
//		     decoder, each with a media timestamp and a presentation time
//
//	  - A stream of another share id is cancelled (0x13); a layer that does
//	    not exist or whose size is outside the limits is cancelled (0x10);
//	    a stream whose gop is not above the highest seen is cancelled
//	    (0x11): the server numbers a viewer's streams in one sequence
//	    whatever their layer, so the higher gop is newer.
//	  - A newer GOP's keyframe supersedes the stream before it (cancelled
//	    0x11); frames still arriving on the old one are dropped.
//	  - A frame that fails a check cancels its stream (0x10); if it was the
//	    stream being decoded, the viewer waits for the next keyframe (Reset).
//	    So does a stream the server reset, and DropGop (the host's decoder
//	    is behind or failed: cancelled 0x12, which the server treats as an
//	    overflow: a step down and a keyframe).
//	  - A layer switch arrives as a new stream whose keyframe has the other
//	    layer's size; every delivered frame carries its layer's size.
//	  - Timeline: every GOP's frames are placed after the previous GOP's on
//	    one media timeline (µs, the caller's clock); a paced video's new GOP
//	    starts on its declared frame grid after the last frame, as many slots
//	    on as the arrival time says. Cameras declared at PacedMinFps or more
//	    get a presentation time from a Playout; slower ones are shown as soon
//	    as decoded (Present 0).
//
// Not safe for concurrent use: libneo serialises calls.
type Viewer struct {
	Session uint32
	info    Info
	limits  Limits

	unsupported string
	maxGop      int64
	current     *Stream
	streams     map[*Stream]struct{}
	needKey     bool
	delivered   bool // a frame went out since the last Reset
	lastTsUs    int64
	layer       int
	playout     *Playout[struct{}]
	closed      bool

	st        ViewerStats
	secFrames int
	secBytes  int
	secTemp   int
	secAt     float64
}

// LayerInfo is one layer of a video's declaration.
type LayerInfo struct {
	Width, Height, Bitrate int
	Transcoded             bool
}

// Info is a video's declaration (CameraInfo; ScreenShareInfo has the same
// fields).
type Info struct {
	ShareID            uint32
	Codec              string
	Width, Height, Fps int
	Layers             []LayerInfo
	TemporalLayers     int
}

func (a Info) sameLayers(b Info) bool {
	if len(a.Layers) != len(b.Layers) || max(1, a.TemporalLayers) != max(1, b.TemporalLayers) {
		return false
	}
	for i := range a.Layers {
		if a.Layers[i] != b.Layers[i] {
			return false
		}
	}
	return true
}

// Limits are the server's size limits for this kind of video.
type Limits struct {
	MaxWidth, MaxHeight, MaxFrameBytes int
	// AnyOrientation: the long side within MaxWidth, the short side within
	// MaxHeight (cameras).
	AnyOrientation bool
}

// DownStream is a received video stream as the viewer needs it.
type DownStream interface {
	// Cancel stops reading it (STOP_SENDING) with a video reset code.
	Cancel(code uint32)
}

// Stream is one accepted s->c stream (one GOP of one layer).
type Stream struct {
	s       DownStream
	gop     uint32
	Layer   int
	cfg     vp9.Config
	checker vp9.GOP
	baseUs  int64
	dead    bool
}

// ViewerStats count since watching began.
type ViewerStats struct {
	Frames, Keyframes, Rejected, Dropped, Streams, StreamsLost, LayerSwitches, Resets int
	BytesReceived                                                                     uint64
	// Layer being received (-1 before the first keyframe) and its size.
	Layer, LayerWidth, LayerHeight int
	// Over the last second.
	Fps, Bitrate float64
	MaxTemporal  int
	// Paced only: the delay added above the fastest recent frame; frames
	// that came after their due time.
	PlayoutDelayMs float64
	LateArrivals   int
}

// Delivery is one thing for the host's decoder of this video, in order.
type Delivery struct {
	// Reset: drop what is queued for the decoder; the next frame is a
	// keyframe. Data is empty.
	Reset bool
	Layer int
	// Width x Height: the coded size of the frame's layer.
	Width, Height int
	Keyframe      bool
	Temporal      uint8
	// TimestampUs: the frame's place on this video's media timeline.
	TimestampUs int64
	// PresentMs: when to show it, on the caller's clock (ms); 0: as soon as
	// it is decoded.
	PresentMs float64
	Data      []byte
}

// Errors of Accept (the stream has been cancelled with the matching code).
var (
	ErrNotWatched = errors.New("camera: stream for a video not watched")
	ErrBadLayer   = errors.New("camera: stream for a layer that cannot be decoded")
	ErrOldGop     = errors.New("camera: stream older than one already seen")
)

// NewViewer starts watching a video at now (ms).
func NewViewer(session uint32, info Info, limits Limits, now float64) *Viewer {
	v := &Viewer{Session: session, limits: limits, streams: map[*Stream]struct{}{}, maxGop: -1, layer: -1, needKey: true, secAt: now, secTemp: -1}
	v.st.Layer = -1
	v.st.MaxTemporal = -1
	v.info = info
	v.pace()
	v.unsupported = v.refuse()
	return v
}

// Info is the declaration being watched.
func (v *Viewer) Info() Info { return v.info }

// Unsupported says why this video will not be delivered ("" when it will).
func (v *Viewer) Unsupported() string { return v.unsupported }

func (v *Viewer) pace() {
	if v.info.Fps >= PacedMinFps {
		if v.playout == nil {
			v.playout = NewPlayout[struct{}](PlayoutOptions{IntervalMs: 1000 / float64(v.info.Fps)})
		} else {
			v.playout.SetInterval(1000 / float64(v.info.Fps))
		}
	} else {
		v.playout = nil
	}
}

func (v *Viewer) badSize(w, h int) bool {
	bad := func(n, m int) bool { return n < 16 || n%2 != 0 || n > 8192 || (m > 0 && n > m) }
	if v.limits.AnyOrientation {
		return bad(max(w, h), v.limits.MaxWidth) || bad(min(w, h), v.limits.MaxHeight)
	}
	return bad(w, v.limits.MaxWidth) || bad(h, v.limits.MaxHeight)
}

func (v *Viewer) refuse() string {
	if !vp9.CodecAllowed(v.info.Codec) {
		return "codec " + v.info.Codec + " is not allowed"
	}
	if v.badSize(v.info.Width, v.info.Height) {
		return "size outside the server's limits"
	}
	if len(v.info.Layers) > 0 && (v.info.Layers[0].Width != v.info.Width || v.info.Layers[0].Height != v.info.Height) {
		return "layer 0 is not the declared size"
	}
	for _, l := range v.info.Layers {
		if v.badSize(l.Width, l.Height) {
			return "a layer size is outside the server's limits"
		}
	}
	return ""
}

// layerDecl is the declared size of a layer (validate.ts layerDecl).
func (v *Viewer) layerDecl(layer int) (int, int, bool) {
	if len(v.info.Layers) == 0 {
		return v.info.Width, v.info.Height, layer == 0
	}
	if layer < 0 || layer >= len(v.info.Layers) {
		return 0, 0, false
	}
	return v.info.Layers[layer].Width, v.info.Layers[layer].Height, true
}

func (v *Viewer) temporalOf(layer int) int {
	if layer < len(v.info.Layers) && v.info.Layers[layer].Transcoded {
		return 1
	}
	return max(1, v.info.TemporalLayers)
}

// Accept takes a new stream's header (after the kind byte) at now (ms).
// On an error the stream has been cancelled.
func (v *Viewer) Accept(h wire.VideoHeader, s DownStream, now float64) (*Stream, error) {
	if v.closed || v.unsupported != "" || h.ShareID != v.info.ShareID {
		s.Cancel(wire.VideoResetEnded)
		return nil, ErrNotWatched
	}
	w, ht, ok := v.layerDecl(int(h.Layer))
	if !ok || v.badSize(w, ht) {
		v.st.Rejected++
		s.Cancel(wire.VideoResetInvalid)
		return nil, ErrBadLayer
	}
	if int64(h.GOP) <= v.maxGop {
		s.Cancel(wire.VideoResetSuperseded)
		return nil, ErrOldGop
	}
	v.maxGop = int64(h.GOP)
	baseUs := max(v.lastTsUs+1, int64(math.Round(now*1000)))
	if v.playout != nil && v.lastTsUs > 0 {
		if media, ok := v.playout.MediaAt(now); ok {
			slotUs := 1e6 / float64(v.info.Fps)
			n := math.Max(1, math.Round((media*1000-float64(v.lastTsUs))/slotUs))
			baseUs = int64(math.Round(float64(v.lastTsUs) + n*slotUs))
		}
	}
	v.lastTsUs = baseUs
	st := &Stream{s: s, gop: h.GOP, Layer: int(h.Layer), cfg: vp9.Config{Width: w, Height: ht, TemporalLayers: v.temporalOf(int(h.Layer))}, baseUs: baseUs}
	v.streams[st] = struct{}{}
	v.st.Streams++
	return st, nil
}

// waitKey: drop until the next keyframe; ok true when the host must be told
// (frames went out since the last Reset).
func (v *Viewer) waitKey() bool {
	v.needKey = true
	if v.delivered {
		v.delivered = false
		v.st.Resets++
		return true
	}
	return false
}

func (v *Viewer) endStream(st *Stream, code uint32) {
	if !st.dead {
		st.dead = true
		st.s.Cancel(code)
	}
	delete(v.streams, st)
	if v.current == st {
		v.current = nil
	}
}

// OnFrame takes one frame read off st at now (ms). It returns what to hand
// the host, in order (nothing, a frame, or a Reset).
func (v *Viewer) OnFrame(st *Stream, f wire.VideoFrame, now float64) []Delivery {
	if v.closed || st.dead {
		return nil
	}
	v.secBytes += len(f.Data)
	v.st.BytesReceived += uint64(len(f.Data))
	v.roll(now)
	info, err := st.checker.Check(f.Keyframe, f.Temporal, f.Data, st.cfg)
	if err != nil {
		v.st.Rejected++
		v.st.Dropped++
		var out []Delivery
		if v.current == st && v.waitKey() {
			out = append(out, Delivery{Reset: true})
		}
		v.endStream(st, wire.VideoResetInvalid)
		return out
	}
	if info.Keyframe {
		if v.current != nil && v.current != st {
			v.endStream(v.current, wire.VideoResetSuperseded)
		}
		v.current = st
		v.st.Keyframes++
		if v.layer != st.Layer {
			if v.layer >= 0 {
				v.st.LayerSwitches++
			}
			v.layer = st.Layer
		}
	} else if v.current != st {
		return nil // a superseded GOP's tail
	}
	if int(f.Temporal) > v.secTemp {
		v.secTemp = int(f.Temporal)
	}
	if v.needKey && !info.Keyframe {
		v.st.Dropped++
		return nil
	}
	if info.Keyframe {
		v.needKey = false
	}
	ts := st.baseUs + int64(f.TS)
	v.lastTsUs = max(v.lastTsUs, ts)
	d := Delivery{Layer: st.Layer, Width: st.cfg.Width, Height: st.cfg.Height, Keyframe: info.Keyframe, Temporal: f.Temporal, TimestampUs: ts, Data: f.Data}
	if v.playout != nil {
		media := float64(ts) / 1000
		if v.playout.Observe(media, now) {
			v.st.LateArrivals++
		}
		d.PresentMs = v.playout.DueAt(media)
		v.st.PlayoutDelayMs = v.playout.DelayMs()
	}
	v.delivered = true
	v.st.Frames++
	v.secFrames++
	v.st.Layer = st.Layer
	v.st.LayerWidth, v.st.LayerHeight = st.cfg.Width, st.cfg.Height
	return []Delivery{d}
}

func (v *Viewer) roll(now float64) {
	dt := now - v.secAt
	if dt < 1000 {
		return
	}
	v.st.Fps = float64(v.secFrames) * 1000 / dt
	v.st.Bitrate = float64(v.secBytes) * 8000 / dt
	v.st.MaxTemporal = v.secTemp
	v.secFrames, v.secBytes, v.secTemp = 0, 0, -1
	v.secAt = now
}

// OnStreamEnd: st ended cleanly (FIN, clean) or failed (the server reset
// it, or the framing broke). It returns a Reset to hand the host, if any.
func (v *Viewer) OnStreamEnd(st *Stream, clean bool) []Delivery {
	if st.dead {
		return nil
	}
	if clean {
		st.dead = true
		delete(v.streams, st)
		return nil
	}
	v.st.StreamsLost++
	var out []Delivery
	if v.current == st && v.waitKey() {
		out = append(out, Delivery{Reset: true})
	}
	v.endStream(st, wire.VideoResetInvalid)
	return out
}

// DropGop gives the current GOP up (the host's decoder is behind or
// failed): its stream is cancelled with 0x12 and the viewer waits for the
// next keyframe.
func (v *Viewer) DropGop() []Delivery {
	var out []Delivery
	v.st.Dropped++
	if v.waitKey() {
		out = append(out, Delivery{Reset: true})
	}
	if v.current != nil {
		v.endStream(v.current, wire.VideoResetCongestion)
	}
	return out
}

// Update: the declaration changed (a restarted camera). It returns a Reset
// when what was delivered is void (another size or layers).
func (v *Viewer) Update(info Info) []Delivery {
	same := info.ShareID == v.info.ShareID && info.Codec == v.info.Codec && info.Width == v.info.Width &&
		info.Height == v.info.Height && info.sameLayers(v.info)
	newShare := info.ShareID != v.info.ShareID
	v.info = info
	if newShare && v.playout != nil {
		v.playout.Reset()
	}
	v.pace()
	if same {
		return nil
	}
	for st := range v.streams {
		v.endStream(st, wire.VideoResetEnded)
	}
	v.maxGop = -1
	v.layer = -1
	v.unsupported = v.refuse()
	if v.waitKey() {
		return []Delivery{{Reset: true}}
	}
	v.needKey = true
	return nil
}

// Close ends every stream (0x13).
func (v *Viewer) Close() {
	v.closed = true
	for st := range v.streams {
		v.endStream(st, wire.VideoResetEnded)
	}
}

// Stats is the viewer's counters at now.
func (v *Viewer) Stats(now float64) ViewerStats {
	v.roll(now)
	return v.st
}
