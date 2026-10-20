package video

import (
	"bufio"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/vp9"
	"github.com/mumble-neo/server/internal/wire"
)

// share is the relay's mutable state of one live share, kept across
// snapshots (the snapshot entry points at it).
type share struct {
	r      *Relay
	id     uint32
	sender model.SessionID
	video  *voice.Bucket
	audio  *voice.Bucket

	lastAsk syncTime

	mu sync.Mutex
	// lastGOP is the highest gop a 0x04 header announced.
	lastGOP uint32
	anyGOP  bool
	// cur is the newest GOP whose keyframe was relayed; only its frames
	// are relayed.
	cur     uint32
	hasCur  bool
	strikes []time.Time
	out     bool // struck out (reported once)
	closed  bool
	ups     map[transport.ReceiveStream]struct{}
}

func newShare(r *Relay, id uint32, sender model.SessionID, videoBits, audioBits, maxFrame uint32) *share {
	// The burst is a second, or one largest frame when that is more: a
	// keyframe the server accepts must fit the bucket.
	window := BucketWindow
	if bytesPerSec := int64(videoBits) / 8; bytesPerSec > 0 {
		window = max(window, time.Duration(int64(maxFrame)+wire.VideoFrameHeaderMax)*time.Second/time.Duration(bytesPerSec)+time.Millisecond)
	}
	return &share{
		r: r, id: id, sender: sender,
		video: voice.NewBucketWindow(videoBits, window),
		audio: voice.NewBucket(audioBits),
		ups:   map[transport.ReceiveStream]struct{}{},
	}
}

// close ends the share: its open 0x04 streams are stopped with 0x13.
func (s *share) close() {
	s.mu.Lock()
	s.closed = true
	ups := s.ups
	s.ups = nil
	s.mu.Unlock()
	for rs := range ups {
		rs.CancelRead(transport.StreamErrorCode(wire.VideoResetEnded))
	}
}

// openGOP registers a new 0x04 stream for gop; false when gop does not
// increase (or the share ended).
func (s *share) openGOP(gop uint32, rs transport.ReceiveStream) (ok, closed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, true
	}
	if s.anyGOP && gop <= s.lastGOP {
		return false, false
	}
	s.lastGOP, s.anyGOP = gop, true
	s.ups[rs] = struct{}{}
	return true, false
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

// relay fans one validated frame of gop out to the viewers. Pushes never
// block; holding s.mu keeps the frames of the share's (at most two) 0x04
// streams in one order for every viewer.
func (s *share) relay(fwd []*forwarder, gop uint32, f wire.VideoFrame) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f.Keyframe {
		if s.hasCur && gop < s.cur {
			return // an older GOP that started after a newer one
		}
		s.cur, s.hasCur = gop, true
	} else if !s.hasCur || gop != s.cur {
		return // the rest of a superseded GOP
	}
	it := item{gop: gop, frame: f}
	for _, w := range fwd {
		w.push(it)
	}
	s.r.stats.forwarded.Add(uint64(len(fwd)))
}

// endGOP unregisters rs; when gop is the relayed GOP its viewers' streams
// end too: FIN when code is 0, else reset with code.
func (s *share) endGOP(rs transport.ReceiveStream, gop uint32, code uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.ups, rs)
	if !s.hasCur || gop != s.cur || s.closed {
		return
	}
	e := s.r.snap.Load().byID[s.id]
	if e == nil || e.live != s {
		return
	}
	for _, w := range e.fwd {
		w.push(item{gop: gop, end: true, code: code})
	}
}

// ask forwards a keyframe wish to the actor, at most every askInterval.
func (s *share) ask() {
	if s.lastAsk.since(askInterval) {
		s.r.askKeyframe(s.id)
	}
}

// ServeUp reads one 0x04 stream (kind byte consumed) from session from until
// it ends, validating and relaying its GOP. The session layer enforces
// wire.MaxVideoUpStreams and the capability. A frame that fails any check
// resets the stream with 0x10 and is a strike; a stream for a share that is
// not from's live share is reset with 0x13; going over max_bitrate resets it
// with 0x14.
func (r *Relay) ServeUp(from model.SessionID, rs transport.ReceiveStream) {
	reset := func(code uint32) { rs.CancelRead(transport.StreamErrorCode(code)) }
	_ = rs.SetReadDeadline(time.Now().Add(headerTimeout))
	br := bufio.NewReaderSize(rs, 16<<10)
	h, err := wire.ReadVideoUpHeader(br)
	snap := r.snap.Load()
	e := snap.bySender[from]
	if err != nil {
		reset(wire.VideoResetInvalid)
		if e != nil && errors.Is(err, io.ErrUnexpectedEOF) {
			r.stats.invalid.Add(1)
			e.live.strike(time.Now())
		}
		return
	}
	if e == nil || e.ID != h.ShareID {
		r.stats.wrongShare.Add(1)
		reset(wire.VideoResetEnded)
		return
	}
	sh := e.live
	if ok, closed := sh.openGOP(h.GOP, rs); !ok {
		if closed {
			r.stats.wrongShare.Add(1)
			reset(wire.VideoResetEnded)
			return
		}
		r.stats.invalid.Add(1)
		reset(wire.VideoResetInvalid)
		sh.strike(time.Now())
		return
	}
	// A GOP stream may idle as long as the sharer's screen does: no read
	// deadline from here on. close() stops it when the share ends.
	_ = rs.SetReadDeadline(time.Time{})
	invalid := func() {
		r.stats.invalid.Add(1)
		reset(wire.VideoResetInvalid)
		sh.endGOP(rs, h.GOP, wire.VideoResetInvalid)
		sh.strike(time.Now())
	}
	cfg := e.Config
	var g vp9.GOP
	for {
		f, err := wire.ReadVideoFrame(br, nil, snap.maxFrame)
		switch {
		case err == nil:
		case errors.Is(err, io.EOF):
			sh.endGOP(rs, h.GOP, 0)
			return
		case errors.Is(err, wire.ErrVideoFrameSize), errors.Is(err, wire.ErrVideoFlags), errors.Is(err, io.ErrUnexpectedEOF):
			invalid()
			return
		default:
			// Reset by the sharer, the share ended, or the session is gone.
			sh.endGOP(rs, h.GOP, wire.VideoResetSuperseded)
			return
		}
		cur := r.snap.Load().byID[h.ShareID]
		if cur == nil || cur.live != sh {
			reset(wire.VideoResetEnded)
			return
		}
		if _, err := g.Check(f.Keyframe, f.Data, cfg); err != nil {
			invalid()
			return
		}
		if !sh.video.Allow(len(f.Data)+wire.VideoFrameHeaderMax, time.Now()) {
			r.stats.overBandwidth.Add(1)
			reset(wire.VideoResetBandwidth)
			sh.endGOP(rs, h.GOP, wire.VideoResetBandwidth)
			return
		}
		r.stats.frames.Add(1)
		sh.relay(cur.fwd, h.GOP, f)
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
