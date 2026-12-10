package video

import (
	"time"

	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Transcoder turns one client layer into the transcoded layer. It is an
// alias of an unnamed interface, so a package declaring the same alias
// (server/internal/transcode) needs no wrapper to be a TranscoderFactory.
type Transcoder = interface {
	// Push hands it one relayed source frame (never blocks; it drops when behind).
	Push(f wire.VideoFrame)
	Close() error
}

// TranscoderFactory starts a transcoder from src (the source layer's size) to out
// at bitrate bits/s; emit receives the output frames in order (Keyframe set on
// keyframes, TS µs since that keyframe). Called from the relay, must not block long.
type TranscoderFactory func(src, out vp9.Config, fps int, bitrate int, emit func(wire.VideoFrame)) (Transcoder, error)

// The transcoded layer (docs/protocol.md section 9, "Transcoded layer").
// Its source is the smallest client layer. A share's transcoder starts when
// a forwarder targets the layer (and a KeyframeRequest for the source layer
// goes out, the transcoder being fed from the next source keyframe on); it
// is fed every relayed source frame (Push may keep f.Data, the relay never
// reuses frame buffers, but must not modify it; likewise the relay keeps
// the Data of emitted frames, so the transcoder must not reuse it); it
// stops TranscodeLinger after its last viewer
// left; it is restarted at a new bitrate (0.7 x the slowest viewer's
// estimate, clamped to TranscodeMinBitrate..TranscodeMaxBitrate) when that
// changed by more than half, or the running one is 25% above it, at most
// every TranscodeRestartEvery. Its
// output is validated (vp9.GOP against the layer's size, one temporal
// layer) before it is relayed as the layer's GOPs, a new GOP per keyframe;
// an invalid frame drops the output until the next keyframe. At most
// Options.MaxTranscoders run at once in the relay; a forwarder refused one
// stays on the smallest client layer at the lowest temporal layer.

// tcState is a share's transcoder. Guarded by share.mu.
type tcState struct {
	t Transcoder
	// gen identifies the running (or starting) transcoder; emits of an
	// older one are ignored.
	gen      uint64
	starting bool
	// slot: holds one of the relay's MaxTranscoders.
	slot    bool
	bitrate int
	started time.Time
	viewers map[*forwarder]struct{}
	linger  *time.Timer
	// srcLive: a source keyframe was fed since the start.
	srcLive bool
	// Output validation and the layer's GOP numbering.
	gop    vp9.GOP
	outGOP uint32
	outOK  bool
}

// tcHandle is a transcoder taken off the share, to close outside s.mu.
type tcHandle struct {
	t    Transcoder
	slot bool
}

// tcSource is the transcoder's source layer (the smallest client layer).
func (s *share) tcSource() int { return s.clientLayers - 1 }

// tcBitrate is the bitrate for the transcoder now: what its slowest viewer
// takes (transcodeShare of its estimate, and no more than its cap's
// max_bitrate). Callers hold s.mu.
func (s *share) tcBitrate() int {
	slowest := 0.0
	for f := range s.tc.viewers {
		if w := f.tcWant(); w > 0 && (slowest == 0 || w < slowest) {
			slowest = w
		}
	}
	b := float64(s.layers[s.tcIndex].Bitrate)
	if slowest > 0 {
		b = slowest
	}
	return int(min(max(b, TranscodeMinBitrate), TranscodeMaxBitrate))
}

// tcUpdate brings the transcoded layer's viewer set up to date with the
// forwarders in changed and starts the transcoder when it gained its first
// viewer (or arms its stop when it lost the last). It returns the keyframe
// wishes that follow (the source layer, on a start).
func (s *share) tcUpdate(changed []*forwarder) uint8 {
	now := time.Now()
	s.mu.Lock()
	if s.closed || s.tcIndex < 0 {
		s.mu.Unlock()
		return 0
	}
	tc := &s.tc
	if tc.viewers == nil {
		tc.viewers = map[*forwarder]struct{}{}
	}
	for _, f := range changed {
		f.mu.Lock()
		held := f.tcHeld
		f.mu.Unlock()
		if held {
			tc.viewers[f] = struct{}{}
		} else {
			delete(tc.viewers, f)
		}
	}
	start, bitrate := false, 0
	if len(tc.viewers) > 0 {
		if tc.linger != nil {
			tc.linger.Stop()
			tc.linger = nil
		}
		if tc.t == nil && !tc.starting {
			if !tc.slot {
				if int(s.r.transcoders[s.kind].Add(1)) > s.r.maxTranscoders(s.kind) {
					s.r.transcoders[s.kind].Add(-1)
					s.tcDenyAll(now)
				} else {
					tc.slot = true
				}
			}
			if tc.slot && len(tc.viewers) > 0 {
				tc.starting, start, bitrate = true, true, s.tcBitrate()
			}
		}
	}
	s.tcArmLinger()
	s.mu.Unlock()
	if start {
		s.tcStart(bitrate)
		return bit(s.tcSource())
	}
	return 0
}

// tcDenyAll refuses the transcoded layer to its viewers. Callers hold s.mu.
func (s *share) tcDenyAll(now time.Time) {
	for f := range s.tc.viewers {
		if !f.tcDenied(now) {
			delete(s.tc.viewers, f)
		}
	}
}

// tcArmLinger arms the stop of a transcoder without viewers. Callers hold
// s.mu.
func (s *share) tcArmLinger() {
	tc := &s.tc
	if len(tc.viewers) > 0 || (tc.t == nil && !tc.starting) || tc.linger != nil || s.closed {
		return
	}
	tc.linger = time.AfterFunc(s.r.tun.TranscodeLinger, s.tcLingerDone)
}

// tcLingerDone stops the transcoder if it still has no viewers.
func (s *share) tcLingerDone() {
	s.mu.Lock()
	s.tc.linger = nil
	if len(s.tc.viewers) > 0 || s.closed {
		s.mu.Unlock()
		return
	}
	if s.tc.starting {
		s.tcArmLinger() // try again once it is up
		s.mu.Unlock()
		return
	}
	h := s.tcTake()
	s.mu.Unlock()
	s.tcClose(h)
}

// tcTake takes the transcoder off the share (its emits are ignored from
// now on). A starting one keeps its slot: tcStart releases it. Callers hold
// s.mu.
func (s *share) tcTake() tcHandle {
	tc := &s.tc
	h := tcHandle{t: tc.t}
	tc.t = nil
	tc.gen++
	if tc.linger != nil {
		tc.linger.Stop()
		tc.linger = nil
	}
	if !tc.starting && tc.slot {
		h.slot, tc.slot = true, false
	}
	return h
}

func (s *share) tcClose(h tcHandle) {
	if h.t != nil {
		if err := h.t.Close(); err != nil {
			s.r.log.Debug("video: transcoder close", "share", s.id, "err", err)
		}
	}
	if h.slot {
		s.r.transcoders[s.kind].Add(-1)
	}
}

// tcStart starts the share's transcoder at bitrate (tc.starting and
// tc.slot are set) outside s.mu.
func (s *share) tcStart(bitrate int) {
	src, out := s.layers[s.tcSource()].Config, s.layers[s.tcIndex].Config
	out.TemporalLayers = 1
	s.mu.Lock()
	s.tc.gen++
	gen := s.tc.gen
	s.mu.Unlock()
	t, err := s.r.opts.Transcode(src, out, TranscodeFPS, bitrate, func(f wire.VideoFrame) { s.tcEmit(gen, f) })
	now := time.Now()
	s.mu.Lock()
	tc := &s.tc
	tc.starting = false
	if err != nil || s.closed || tc.gen != gen {
		var h tcHandle
		h.t = t
		if tc.t == nil && tc.slot {
			h.slot, tc.slot = true, false
		}
		if err != nil {
			s.tcDenyAll(now)
		}
		s.mu.Unlock()
		if err != nil {
			s.r.log.Warn("video: transcoder did not start", "share", s.id, "err", err)
		}
		s.tcClose(h)
		return
	}
	tc.t, tc.bitrate, tc.started = t, bitrate, now
	tc.srcLive, tc.outOK = false, false
	s.st.transcodeStarts.Add(1)
	s.tcArmLinger()
	s.mu.Unlock()
	s.r.log.Debug("video: transcoder started", "share", s.id, "bitrate", bitrate,
		"src", src, "out", out)
}

// tcFeed is the transcoder to push a relayed frame of layer to (nil when
// it is not the source or no transcoder runs), and whether the transcoder
// should restart at a new bitrate. Callers hold s.mu.
func (s *share) tcFeed(layer int, f wire.VideoFrame, now time.Time) (Transcoder, bool) {
	tc := &s.tc
	if s.tcIndex < 0 || layer != s.tcSource() || tc.t == nil {
		return nil, false
	}
	if f.Keyframe {
		tc.srcLive = true
	}
	var feed Transcoder
	if tc.srcLive {
		feed = tc.t
	}
	restart := false
	if now.Sub(tc.started) >= s.r.tun.TranscodeRestartEvery {
		// Down as soon as it runs above what its slowest viewer can take
		// (it started on an older, higher estimate: at its viewer's link it
		// stalls them); otherwise only for a change of more than half, as
		// a restart costs a keyframe.
		want := s.tcBitrate()
		diff := want - tc.bitrate
		restart = 2*max(diff, -diff) > tc.bitrate || float64(tc.bitrate) > transcodeOver*float64(want)
	}
	return feed, restart
}

// tcRestart restarts the transcoder at the current bitrate (keeping its
// slot) and asks for a source keyframe.
func (s *share) tcRestart() {
	s.mu.Lock()
	tc := &s.tc
	if tc.t == nil || tc.starting || s.closed {
		s.mu.Unlock()
		return
	}
	old := tc.t
	tc.t = nil
	tc.starting = true
	bitrate := s.tcBitrate()
	s.mu.Unlock()
	if err := old.Close(); err != nil {
		s.r.log.Debug("video: transcoder close", "share", s.id, "err", err)
	}
	s.tcStart(bitrate)
	s.ask(bit(s.tcSource()))
}

// tcEmit validates one output frame of transcoder gen and relays it as
// the transcoded layer.
func (s *share) tcEmit(gen uint64, f wire.VideoFrame) {
	s.mu.Lock()
	tc := &s.tc
	if s.closed || gen != tc.gen {
		s.mu.Unlock()
		return
	}
	if f.Keyframe {
		tc.gop = vp9.GOP{}
		tc.outGOP++
		tc.outOK = true
	}
	if !tc.outOK {
		s.mu.Unlock()
		return
	}
	out := s.layers[s.tcIndex].Config
	out.TemporalLayers = 1
	if _, err := tc.gop.Check(f.Keyframe, 0, f.Data, out); err != nil {
		tc.outOK = false
		s.mu.Unlock()
		s.st.transcodeInvalid.Add(1)
		s.r.log.Warn("video: invalid transcoder output", "share", s.id, "err", err)
		return
	}
	gop := tc.outGOP
	s.mu.Unlock()
	s.st.transcodeFrames.Add(1)
	f.Temporal = 0
	e := s.r.snap.Load().byID[s.id]
	if e == nil || e.live != s {
		return
	}
	s.relay(e.fwd, s.tcIndex, gop, f)
}
