package video

import (
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/wire"
)

// item is one queued frame of a layer's GOP (gop is the relay's GOP number
// of that layer, not the viewer's), or (end) the end of that GOP: FIN when
// code is 0, else a reset with code. enq is when it was pushed.
type item struct {
	layer int
	gop   uint32
	frame wire.VideoFrame
	enq   time.Time
	end   bool
	code  uint32
}

// act is what a forwarder asks of its share after a push or a step: the
// client layers it needs a keyframe of (bit per layer), and whether it
// started (+1) or stopped (-1) needing the transcoded layer.
type act struct {
	keyframes uint8
	tc        int8
}

// forwarder delivers one share to one viewer: a byte-bounded queue filled
// by push (never blocking) and drained by run onto one 0x14 stream per GOP,
// and the viewer's adaptation state (adapt.go).
//
// Push accepts a keyframe of the target layer (which starts a new viewer
// stream, switching layer when the target differs), a keyframe of the
// current layer while an up switch is pending, and the inter frames of the
// accepted GOP whose temporal layer is forwarded. A keyframe arriving while
// frames of the previous stream are still queued drops them and resets
// that stream with 0x11. A frame that does not fit the queue drops
// everything queued, resets the current stream with 0x12, steps the viewer
// down, discards frames until a keyframe of the (new) target layer and asks
// for one. Either reset interrupts a write blocked on the viewer.
type forwarder struct {
	sh     *share
	viewer model.SessionID
	sink   Sink
	limit  int
	tun    *Tuning
	wake   chan struct{}
	done   chan struct{}

	mu      sync.Mutex
	q       []item
	bytes   int
	stopped bool

	// Push side. layer is the layer of the last accepted keyframe (-1
	// before the first), inGOP its GOP; inOK is false once that GOP ended
	// or was dropped. target is the layer to switch to (layer when not
	// switching) and targetT the highest temporal layer forwarded once
	// there; maxT is the highest forwarded on layer. dropping: only a
	// keyframe of target is accepted (a new viewer, or after an overflow
	// or a lost stream).
	layer    int
	inGOP    uint32
	inOK     bool
	target   int
	targetT  int
	maxT     int
	dropping bool

	// Run side: cur is the open stream of (curLayer, curGOP) (nil while
	// opening, or once it ended); dead means that GOP's stream was reset,
	// so the rest of it is dropped.
	cur      transport.SendStream
	curLayer int
	curGOP   uint32
	hasCur   bool
	dead     bool

	// Adaptation.
	est        estimator
	writing    bool
	writingEnq time.Time
	started    time.Time
	lastDown   time.Time
	lastUp     time.Time
	lastBusy   time.Time
	lastSwitch time.Time
	upWait     time.Duration
	// tcHeld: counted among the transcoded layer's viewers (target or
	// layer is it); tcRetry: refused a transcoder, do not ask before.
	tcHeld  bool
	tcRetry time.Time
}

func newForwarder(sh *share, viewer model.SessionID, sink Sink, limit int) *forwarder {
	small := sh.clientLayers - 1
	return &forwarder{
		sh: sh, viewer: viewer, sink: sink, limit: limit, tun: &sh.r.tun,
		wake: make(chan struct{}, 1), done: make(chan struct{}),
		layer: -1, target: small, targetT: topTemporal(&sh.layers[small]),
		dropping: true, started: time.Now(), upWait: sh.r.tun.UpStable,
	}
}

func bit(layer int) uint8 { return 1 << uint(layer) }

// keyBit is the keyframe wish for layer: none for the transcoded layer
// (its transcoder makes a keyframe every 2 s on its own).
func (f *forwarder) keyBit(layer int) uint8 {
	if layer < 0 || layer >= f.sh.clientLayers {
		return 0
	}
	return bit(layer)
}

// resetCur resets the current stream with code and marks curGOP dead.
// Callers hold f.mu.
func (f *forwarder) resetCur(code uint32) {
	if f.cur != nil {
		f.cur.CancelWrite(transport.StreamErrorCode(code))
		f.cur = nil
	}
	f.dead = true
}

// push queues it without blocking and runs the adaptation; active has a
// bit per client layer that sent a frame within Tuning.PausedAfter.
func (f *forwarder) push(it item, active uint8) act {
	f.mu.Lock()
	if f.stopped {
		f.mu.Unlock()
		return act{}
	}
	if it.end {
		if f.inOK && it.layer == f.layer && it.gop == f.inGOP {
			f.inOK = false
			f.q = append(f.q, it)
			f.mu.Unlock()
			f.signal()
			return act{}
		}
		f.mu.Unlock()
		return act{}
	}
	now := it.enq
	fr := &it.frame
	queued := false
	var a act
	switch {
	case fr.Keyframe && f.acceptKey(it.layer):
		f.startGOP(it, now)
		queued = true
	case fr.Keyframe:
	case f.inOK && !f.dropping && it.layer == f.layer && it.gop == f.inGOP && int(fr.Temporal) <= f.maxT:
		queued = true
	}
	if queued {
		n := len(fr.Data)
		if f.bytes+n > f.limit && len(f.q) > 0 {
			f.overflow()
			a = f.down(now, true)
			a.keyframes |= f.keyBit(f.target)
			f.holdTC(&a)
			f.mu.Unlock()
			return a
		}
		f.q = append(f.q, it)
		f.bytes += n
	}
	a = f.adapt(now, active)
	f.holdTC(&a)
	f.mu.Unlock()
	if queued {
		f.signal()
	}
	return a
}

// acceptKey reports whether a keyframe of layer starts the viewer's next
// stream: always for the target; for the current layer only while an up
// switch is pending (the viewer keeps watching until the larger layer's
// keyframe), never while dropping or switching down.
func (f *forwarder) acceptKey(layer int) bool {
	if layer == f.target {
		return true
	}
	return !f.dropping && f.layer >= 0 && layer == f.layer && f.target < f.layer
}

// startGOP makes it (an accepted keyframe) the start of the viewer's next
// stream. Callers hold f.mu.
func (f *forwarder) startGOP(it item, now time.Time) {
	behind := false
	kept := f.q[:0]
	for _, q := range f.q {
		if q.end {
			kept = append(kept, q)
			continue
		}
		behind = true
		f.bytes -= len(q.frame.Data)
	}
	clear(f.q[len(kept):])
	f.q = kept
	if behind && f.hasCur && !f.dead {
		f.resetCur(wire.VideoResetSuperseded)
		f.sh.r.stats.superseded.Add(1)
	}
	if it.layer != f.layer {
		if f.layer >= 0 {
			f.sh.r.stats.switches.Add(1)
			f.lastSwitch = now
		}
		f.maxT = f.targetT
	}
	f.layer, f.inGOP, f.inOK, f.dropping = it.layer, it.gop, true, false
	f.maxT = min(f.maxT, topTemporal(&f.sh.layers[f.layer]))
	if f.target == f.layer {
		f.targetT = f.maxT
	}
}

// overflow drops everything queued and the current stream (0x12); frames
// are discarded until a keyframe of the target. Callers hold f.mu.
func (f *forwarder) overflow() {
	clear(f.q)
	f.q, f.bytes = f.q[:0], 0
	if f.hasCur && !f.dead {
		f.resetCur(wire.VideoResetCongestion)
	}
	f.dropping, f.inOK = true, false
	f.sh.r.stats.congested.Add(1)
}

// queueDelay is how long the oldest frame not yet written (or being
// written) has waited. Callers hold f.mu.
func (f *forwarder) queueDelay(now time.Time) time.Duration {
	var oldest time.Time
	if f.writing {
		oldest = f.writingEnq
	}
	for _, q := range f.q {
		if !q.end {
			if oldest.IsZero() || q.enq.Before(oldest) {
				oldest = q.enq
			}
			break
		}
	}
	if oldest.IsZero() {
		return 0
	}
	return now.Sub(oldest)
}

// adapt runs the adaptation after a push. Callers hold f.mu.
func (f *forwarder) adapt(now time.Time, active uint8) act {
	delay := f.queueDelay(now)
	if delay > f.tun.UpQueueDelay {
		f.lastBusy = now
	}
	a := f.checkPaused(active)
	var b act
	if delay > f.tun.DownDelay {
		b = f.down(now, false)
	} else {
		b = f.up(now, active)
	}
	a.keyframes |= b.keyframes
	return a
}

// checkPaused moves a target that is a paused client layer (no frame for
// Tuning.PausedAfter while another client layer sends) to the largest
// client layer that sends. Callers hold f.mu.
func (f *forwarder) checkPaused(active uint8) act {
	if active == 0 || f.target >= f.sh.clientLayers || active&bit(f.target) != 0 {
		return act{}
	}
	for l := 0; l < f.sh.clientLayers; l++ {
		if active&bit(l) != 0 {
			f.target = l
			f.targetT = max(fitTemporal(&f.sh.layers[l], f.est.est, 1, true), 0)
			return act{keyframes: bit(l)}
		}
	}
	return act{}
}

// down steps one rung down: cancel a pending up switch; or drop the
// highest temporal layer still forwarded (at once, also from the queue);
// or, at the lowest, target the next smaller layer (asking for its
// keyframe). Unless forced (an overflow or a lost stream) it waits
// Tuning.DownHold after the previous step, and does nothing while a switch
// to a smaller layer is pending: the queue of the current layer keeps the
// delay high until the target's keyframe arrives (up to its keyframe
// interval, 2 s), and stepping again meanwhile took viewers two rungs down
// for one congestion (a 2 Mbit/s viewer of a high-quality share landed on
// the transcoded layer). Callers hold f.mu.
func (f *forwarder) down(now time.Time, forced bool) act {
	if !forced && !f.lastDown.IsZero() && now.Sub(f.lastDown) < f.tun.DownHold {
		return act{}
	}
	if !forced && f.layer >= 0 && f.target > f.layer {
		return act{}
	}
	var a act
	stepped := true
	switch {
	case f.layer >= 0 && f.target < f.layer:
		f.target, f.targetT = f.layer, f.maxT
	case f.target == f.layer && f.maxT > 0:
		f.maxT--
		f.targetT = f.maxT
		f.purgeAbove()
	case f.target != f.layer && f.targetT > 0:
		f.targetT--
	case f.target+1 < len(f.sh.layers) && (f.target+1 != f.sh.tcIndex || !now.Before(f.tcRetry)):
		f.target++
		f.targetT = max(fitTemporal(&f.sh.layers[f.target], f.est.est, 1, true), 0)
		a.keyframes = f.keyBit(f.target)
	default:
		stepped = false
	}
	if !stepped {
		return a
	}
	f.sh.r.stats.stepsDown.Add(1)
	// The first down step soon after an up step is that probe failing: the
	// next one waits twice as long. Further steps down are the link getting
	// worse, not the probe failing again (counting them took the wait from
	// 20 s to 40 s for a viewer whose link went 2M -> 600k right after a
	// probe, and it stayed on 640x360 for 24 s after the link came back).
	if !f.lastUp.IsZero() && now.Sub(f.lastUp) < f.tun.UpRetryWindow && f.lastDown.Before(f.lastUp) {
		f.upWait = min(2*f.upWait, f.tun.UpMaxWait)
	}
	f.lastDown = now
	return a
}

// purgeAbove drops queued inter frames above maxT. Callers hold f.mu.
func (f *forwarder) purgeAbove() {
	kept := f.q[:0]
	for _, q := range f.q {
		if !q.end && !q.frame.Keyframe && int(q.frame.Temporal) > f.maxT {
			f.bytes -= len(q.frame.Data)
			continue
		}
		kept = append(kept, q)
	}
	clear(f.q[len(kept):])
	f.q = kept
}

// up steps one rung up after a calm period: forward one more temporal
// layer, or target the next larger layer (asking for its keyframe) unless
// it is paused; with an estimate, only when it is Tuning.UpHeadroom times
// the next rung's need. Callers hold f.mu.
func (f *forwarder) up(now time.Time, active uint8) act {
	if f.dropping || f.layer < 0 || f.target != f.layer {
		return act{}
	}
	if !f.lastDown.IsZero() && now.Sub(f.lastDown) >= f.tun.UpMaxWait {
		f.upWait = f.tun.UpStable
	}
	// An up step that held for the retry window succeeded (the mirror of
	// the failure rule in down): the next one, the following rung of a
	// recovery, waits the normal calm period, not the backoff of probes
	// that failed before.
	if !f.lastUp.IsZero() && f.lastDown.Before(f.lastUp) && now.Sub(f.lastUp) >= f.tun.UpRetryWindow {
		f.upWait = f.tun.UpStable
	}
	calm := f.started
	for _, t := range []time.Time{f.lastDown, f.lastUp, f.lastBusy, f.lastSwitch} {
		if t.After(calm) {
			calm = t
		}
	}
	if now.Sub(calm) < f.upWait {
		return act{}
	}
	var a act
	l := &f.sh.layers[f.layer]
	est := f.est.est
	if f.maxT < topTemporal(l) {
		if est > 0 && need(l, f.maxT+1)*f.tun.UpHeadroom > est {
			return a
		}
		f.maxT++
		f.targetT = f.maxT
	} else {
		next := f.layer - 1
		if next < 0 || (next < f.sh.clientLayers && active&bit(next) == 0) {
			return a
		}
		t := fitTemporal(&f.sh.layers[next], est, f.tun.UpHeadroom, false)
		if t < 0 {
			return a
		}
		f.target, f.targetT = next, t
		a.keyframes = f.keyBit(next)
	}
	f.lastUp = now
	f.sh.r.stats.stepsUp.Add(1)
	return a
}

// holdTC records in a whether the forwarder started or stopped needing
// the transcoded layer. Callers hold f.mu.
func (f *forwarder) holdTC(a *act) {
	tc := f.sh.tcIndex
	held := tc >= 0 && !f.stopped && (f.target == tc || f.layer == tc)
	if held == f.tcHeld {
		return
	}
	f.tcHeld = held
	if held {
		a.tc = 1
	} else {
		a.tc = -1
	}
}

// tcDenied takes the forwarder off the transcoded layer it could not get
// (the global cap): it stays on the smallest client layer at the lowest
// temporal layer and does not ask again for Tuning.TranscodeRestartEvery.
// It reports whether the forwarder still holds the layer (it is on it).
func (f *forwarder) tcDenied(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	tc := f.sh.tcIndex
	f.tcRetry = now.Add(f.tun.TranscodeRestartEvery)
	if f.target == tc {
		f.target = tc - 1
		f.targetT = 0
		if f.layer == f.target {
			f.maxT = 0
			f.purgeAbove()
		}
	}
	f.tcHeld = f.layer == tc && !f.stopped
	return f.tcHeld
}

// estimate is the viewer's bandwidth estimate (0: none yet).
func (f *forwarder) estimate() float64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.est.est
}

func (f *forwarder) state() ViewerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return ViewerState{Layer: f.layer, Target: f.target, MaxTemporal: f.maxT, Estimate: f.est.est}
}

func (f *forwarder) signal() {
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// stop ends the forwarder: the open stream is reset with 0x13, and it
// stops counting as a viewer of the transcoded layer.
func (f *forwarder) stop() {
	f.mu.Lock()
	if f.stopped {
		f.mu.Unlock()
		return
	}
	f.stopped = true
	clear(f.q)
	f.q, f.bytes = nil, 0
	f.resetCur(wire.VideoResetEnded)
	var a act
	f.holdTC(&a)
	f.mu.Unlock()
	close(f.done)
	f.sh.apply(f, a)
}

// next waits for the next item; false once stopped. For a frame it marks
// the forwarder writing (queue delay counts from its enqueue time) and
// reports whether more frames wait behind it.
func (f *forwarder) next() (it item, backlogged, ok bool) {
	f.mu.Lock()
	for len(f.q) == 0 && !f.stopped {
		f.mu.Unlock()
		select {
		case <-f.wake:
		case <-f.done:
		}
		f.mu.Lock()
	}
	if f.stopped {
		f.mu.Unlock()
		return item{}, false, false
	}
	it = f.q[0]
	f.q[0] = item{}
	f.q = f.q[1:]
	f.bytes -= len(it.frame.Data)
	if !it.end {
		f.writing, f.writingEnq = true, it.enq
		for _, q := range f.q {
			if !q.end {
				backlogged = true
				break
			}
		}
	}
	f.mu.Unlock()
	return it, backlogged, true
}

func (f *forwarder) run() {
	hdr := make([]byte, 0, wire.VideoFrameHeaderMax)
	for {
		it, backlogged, ok := f.next()
		if !ok {
			return
		}
		if it.end {
			f.mu.Lock()
			if f.hasCur && f.curLayer == it.layer && f.curGOP == it.gop && f.cur != nil {
				s := f.cur
				f.cur, f.dead = nil, true
				if it.code == 0 {
					_ = s.Close()
				} else {
					s.CancelWrite(transport.StreamErrorCode(it.code))
				}
			}
			f.mu.Unlock()
			continue
		}
		if it.frame.Keyframe && (!f.hasCur || it.layer != f.curLayer || it.gop != f.curGOP) {
			if !f.open(it.layer, it.gop) {
				f.doneWriting(0, 0, false)
				continue
			}
		}
		f.mu.Lock()
		s := f.cur
		if s == nil || f.dead || it.layer != f.curLayer || it.gop != f.curGOP {
			f.mu.Unlock()
			f.doneWriting(0, 0, false)
			continue
		}
		f.mu.Unlock()
		hdr = wire.AppendVideoFrameHeader(hdr[:0], len(it.frame.Data), it.frame.Flags(), it.frame.TS)
		start := time.Now()
		ok = f.write(s, hdr, it.frame.Data)
		var n int
		if ok {
			n = len(hdr) + len(it.frame.Data)
		}
		f.doneWriting(n, time.Since(start), backlogged)
	}
}

// doneWriting ends a frame's write: n bytes in d (0: nothing measured).
func (f *forwarder) doneWriting(n int, d time.Duration, backlogged bool) {
	f.mu.Lock()
	f.writing = false
	if n > 0 {
		f.est.add(n, d, backlogged, f.tun.SampleBytes)
	}
	f.mu.Unlock()
}

// lost handles a viewer stream that could not be opened or written (a
// deadline, the viewer stopping the stream, the session ending): the GOP
// is lost, the viewer steps down and a keyframe of its target is asked
// for. Callers hold f.mu; the returned act is applied after unlocking.
func (f *forwarder) lost() act {
	f.dropping, f.inOK = true, false
	clear(f.q)
	f.q, f.bytes = f.q[:0], 0
	f.sh.r.stats.congested.Add(1)
	a := f.down(time.Now(), true)
	a.keyframes |= f.keyBit(f.target)
	f.holdTC(&a)
	return a
}

// write writes bufs to s; on failure the GOP is lost (lost): s is reset
// with 0x12 unless push or stop already reset it.
func (f *forwarder) write(s transport.SendStream, bufs ...[]byte) bool {
	_ = s.SetWriteDeadline(time.Now().Add(writeTimeout))
	var err error
	for _, b := range bufs {
		if _, err = s.Write(b); err != nil {
			break
		}
	}
	if err == nil {
		return true
	}
	f.mu.Lock()
	var a act
	if f.cur == s && !f.stopped {
		f.resetCur(wire.VideoResetCongestion)
		a = f.lost()
	}
	f.mu.Unlock()
	f.sh.apply(f, a)
	return false
}

// open finishes the previous stream (FIN) and opens the viewer's next one
// for (layer, gop), writing a header built from the relay's own state with
// the viewer's own GOP counter. false when the GOP is lost (the open or the
// header write failed, or a reset overtook it).
func (f *forwarder) open(layer int, gop uint32) bool {
	f.mu.Lock()
	old := f.cur
	f.cur, f.curLayer, f.curGOP, f.hasCur, f.dead = nil, layer, gop, true, false
	f.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	s, err := f.sink.OpenVideoStream()
	f.mu.Lock()
	if err != nil {
		var a act
		if !f.stopped && f.curLayer == layer && f.curGOP == gop && !f.dead {
			f.dead = true
			a = f.lost()
		}
		f.mu.Unlock()
		f.sh.apply(f, a)
		return false
	}
	if f.stopped || f.curLayer != layer || f.curGOP != gop || f.dead {
		f.mu.Unlock()
		code := wire.VideoResetSuperseded
		if f.stopped {
			code = wire.VideoResetEnded
		}
		s.CancelWrite(transport.StreamErrorCode(code))
		return false
	}
	// Published before the header is written, so push and stop can reset
	// it even while that write blocks.
	f.cur = s
	f.mu.Unlock()
	h := wire.VideoHeader{Sender: uint32(f.sh.sender), ShareID: f.sh.id, Layer: uint8(layer), GOP: f.sh.nextDownGOP(f.viewer)}
	return f.write(s, wire.AppendVideoDownHeader(nil, h))
}
