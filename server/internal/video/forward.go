package video

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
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
	// qbytes is bytes as of the last unlock, for the link's bound.
	qbytes atomic.Int64
	// link is shared by every forwarder of the viewer (link.go).
	link *link
	// cap is the viewer's Cap; capLayer the largest layer it allows and
	// ceilT its highest temporal layer on each layer (cap.go).
	cap      Cap
	capLayer int
	ceilT    []int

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

	// pend is an up switch under way (make before break, see pending);
	// retire holds streams a switch ended, for run to FIN (it may still be
	// writing on them).
	pend   *pending
	retire []transport.SendStream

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

// pending is an up switch under way, make before break: the larger layer's
// keyframe goes out on a stream of its own (writePend) while the viewer
// goes on watching the current layer on its stream, and the switch happens
// once that keyframe is written (commitPend). Until then the frames of its
// GOP that follow wait in q. The keyframe's wait counts in the queue delay,
// so a link that does not carry it within Tuning.DownDelay steps down,
// which abandons the switch (abortPend): the viewer never stopped seeing
// the smaller layer. (Switching at once, the viewer saw nothing until the
// whole keyframe had arrived: 3 s for a high-quality 1080p keyframe on a
// 2 Mbit/s link,.)
type pending struct {
	layer int
	gop   uint32
	key   item
	q     []item
	bytes int                  // of key and q (counted in forwarder.bytes)
	s     transport.SendStream // its stream, once open
}

func newForwarder(sh *share, viewer model.SessionID, sink Sink, limit int, lk *link, c Cap) *forwarder {
	f := &forwarder{
		sh: sh, viewer: viewer, sink: sink, limit: limit, tun: &sh.r.tun, link: lk,
		wake: make(chan struct{}, 1), done: make(chan struct{}),
		layer: -1, dropping: true, started: time.Now(), upWait: sh.r.tun.UpStable,
	}
	f.applyCap(c)
	// The first stream is of the smallest client layer (no estimate yet),
	// or the largest the cap allows when that is smaller.
	f.target = max(sh.clientLayers-1, f.capLayer)
	f.targetT = f.topT(f.target)
	return f
}

// unlock publishes the queued byte count (for the link's bound) and
// unlocks f.mu.
func (f *forwarder) unlock() {
	f.qbytes.Store(int64(f.bytes))
	f.mu.Unlock()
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
		f.unlock()
		return act{}
	}
	if it.end {
		if p := f.pend; p != nil && it.layer == p.layer && it.gop == p.gop {
			p.q = append(p.q, it)
			f.unlock()
			return act{}
		}
		if f.inOK && it.layer == f.layer && it.gop == f.inGOP {
			f.inOK = false
			f.q = append(f.q, it)
			f.unlock()
			f.signal()
			return act{}
		}
		f.unlock()
		return act{}
	}
	now := it.enq
	fr := &it.frame
	queued, pended, again := false, false, false
	var a act
	switch {
	case fr.Keyframe && f.upKey(it.layer):
		// Not while run is opening the current layer's next stream (or has
		// its keyframe queued): its gop would be newer than the switch's,
		// and the viewer refuses a stream older than one it has. The next
		// keyframe will do.
		pended = !f.opening()
		again = !pended
	case fr.Keyframe && f.acceptKey(it.layer):
		if f.pend != nil && it.layer == f.layer {
			// The current layer starts a new GOP, on a newer stream than the
			// switch's: the viewer would refuse the switch's. It starts over
			// at the target's next keyframe.
			f.abortPend(wire.VideoResetSuperseded)
			again = true
		}
		f.startGOP(it, now)
		queued = true
	case fr.Keyframe:
	case f.pend != nil && it.layer == f.pend.layer && it.gop == f.pend.gop && int(fr.Temporal) <= f.targetT:
		pended = true
	case f.inOK && !f.dropping && it.layer == f.layer && it.gop == f.inGOP && int(fr.Temporal) <= f.maxT:
		queued = true
	}
	if pended && fr.Keyframe && f.bytes+len(fr.Data) > f.limit {
		// No room for the switch's keyframe beside what the current layer
		// has queued: that queue is the congestion to see to first.
		pended = false
	}
	if queued || pended {
		n := len(fr.Data)
		waiting := len(f.q) > 0 || (pended && !fr.Keyframe)
		if (f.bytes+n > f.limit || f.link.over(n)) && waiting {
			f.overflow()
			a = f.down(now, true)
			a.keyframes |= f.keyBit(f.target)
			f.holdTC(&a)
			f.unlock()
			return a
		}
		switch {
		case queued:
			f.q = append(f.q, it)
		case fr.Keyframe:
			f.startPend(it)
		default:
			f.pend.q = append(f.pend.q, it)
			f.pend.bytes += n
		}
		f.bytes += n
	}
	a = f.adapt(now, active)
	f.syncPend()
	if again && f.target < f.layer {
		a.keyframes |= f.keyBit(f.target)
	}
	f.holdTC(&a)
	f.unlock()
	if queued {
		f.signal()
	}
	return a
}

// opening reports whether run is opening the next stream of the current
// layer, or will once it reaches a keyframe queued for it. Callers hold
// f.mu.
func (f *forwarder) opening() bool {
	if f.hasCur && f.cur == nil && !f.dead {
		return true
	}
	for _, q := range f.q {
		if !q.end && q.frame.Keyframe {
			return true
		}
	}
	return false
}

// upKey reports whether a keyframe of layer starts a make-before-break up
// switch (pending): it is the target, larger than the layer the viewer is
// watching, and that layer's GOP is flowing.
func (f *forwarder) upKey(layer int) bool {
	return layer == f.target && f.layer >= 0 && layer < f.layer && f.inOK && !f.dropping
}

// startPend starts an up switch with it, the target's keyframe (its bytes
// are counted by the caller), replacing one under way. Callers hold f.mu.
func (f *forwarder) startPend(it item) {
	f.abortPend(wire.VideoResetSuperseded)
	p := &pending{layer: it.layer, gop: it.gop, key: it, bytes: len(it.frame.Data)}
	f.pend = p
	// Its keyframe shares the link with run's writes: they measure only a
	// part of it until the switch is made or abandoned.
	f.est.breakRun()
	go f.writePend(p)
}

// abortPend abandons the up switch under way, if any: its stream is reset
// with code (interrupting the keyframe's write) and the viewer stays on
// its layer. Callers hold f.mu.
func (f *forwarder) abortPend(code uint32) {
	p := f.pend
	if p == nil {
		return
	}
	f.pend = nil
	f.bytes -= p.bytes
	if p.s != nil {
		p.s.CancelWrite(transport.StreamErrorCode(code))
		if code == wire.VideoResetSuperseded {
			f.sh.st.superseded.Add(1)
		}
	}
}

// syncPend abandons the up switch under way when the viewer no longer
// targets its layer (a down step, a paused layer) or drops frames until a
// keyframe. Callers hold f.mu.
func (f *forwarder) syncPend() {
	if f.pend != nil && (f.pend.layer != f.target || f.dropping || f.stopped) {
		f.abortPend(wire.VideoResetSuperseded)
	}
}

// writePend writes the keyframe of the up switch p on a stream of its own,
// alongside the viewer's current stream, then makes the switch.
func (f *forwarder) writePend(p *pending) {
	s, err := f.sink.OpenVideoStream(f.sh.kind)
	f.mu.Lock()
	if f.pend != p || f.stopped || err != nil {
		if err == nil {
			code := wire.VideoResetSuperseded
			if f.stopped {
				code = wire.VideoResetEnded
			}
			s.CancelWrite(transport.StreamErrorCode(code))
		} else if f.pend == p {
			// The viewer cannot take a new stream: stay where it is.
			f.abortPend(0)
			f.target, f.targetT = f.layer, f.maxT
		}
		f.unlock()
		return
	}
	p.s = s
	f.unlock()
	h := wire.VideoHeader{Sender: uint32(f.sh.sender), ShareID: f.sh.id, Layer: uint8(p.layer), GOP: f.sh.nextDownGOP(f.viewer)}
	k := &p.key.frame
	fh := wire.AppendVideoFrameHeader(nil, len(k.Data), k.Flags(), k.TS)
	_ = s.SetWriteDeadline(time.Now().Add(writeTimeout))
	_, err = s.Write(wire.AppendVideoDownHeader(nil, h))
	if err == nil {
		_, err = s.Write(fh)
	}
	if err == nil {
		_, err = s.Write(k.Data)
	}
	f.mu.Lock()
	if f.pend != p {
		// Abandoned meanwhile (abortPend reset the stream).
		f.unlock()
		return
	}
	if err != nil {
		f.abortPend(wire.VideoResetCongestion)
		f.target, f.targetT = f.layer, f.maxT
		f.unlock()
		return
	}
	// Not a bandwidth sample: written alongside run's writes, from a
	// window that was not full (see estimator).
	f.commitPend(p, time.Now())
	f.unlock()
	f.signal()
}

// commitPend makes the switch of p, whose keyframe is written: its stream
// becomes the viewer's current one, the frames that followed the keyframe
// are queued on it, and the stream of the layer left behind is done (what
// is queued of it dropped; run FINs it). Callers hold f.mu.
func (f *forwarder) commitPend(p *pending, now time.Time) {
	f.pend = nil
	for _, q := range f.q {
		f.bytes -= len(q.frame.Data)
	}
	clear(f.q)
	f.q = f.q[:0]
	if f.cur != nil && !f.dead {
		f.retire = append(f.retire, f.cur)
	}
	f.cur, f.curLayer, f.curGOP, f.hasCur, f.dead = p.s, p.layer, p.gop, true, false
	f.bytes -= len(p.key.frame.Data)
	if p.layer != f.layer {
		f.sh.st.switches.Add(1)
		f.lastSwitch = now
	}
	f.layer, f.inGOP, f.inOK, f.dropping = p.layer, p.gop, true, false
	f.maxT = f.clampT(f.layer, f.targetT)
	if f.target == f.layer {
		f.targetT = f.maxT
	}
	for _, q := range p.q {
		if q.end {
			f.inOK = false
		}
	}
	f.q = append(f.q, p.q...)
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
	// Switching down, a frame of the larger layer still being written (a
	// keyframe takes seconds on a link that cannot carry that layer) would
	// hold the smaller layer's keyframe back: it goes too.
	if f.writing && it.layer > f.layer && f.layer >= 0 {
		behind = true
	}
	if behind && f.hasCur && !f.dead {
		f.resetCur(wire.VideoResetSuperseded)
		f.sh.st.superseded.Add(1)
	}
	if it.layer != f.layer {
		if f.layer >= 0 {
			f.sh.st.switches.Add(1)
			f.lastSwitch = now
		}
		f.maxT = f.targetT
	}
	f.layer, f.inGOP, f.inOK, f.dropping = it.layer, it.gop, true, false
	f.maxT = f.clampT(f.layer, f.maxT)
	if f.target == f.layer {
		f.targetT = f.maxT
	}
}

// overflow drops everything queued and the current stream (0x12); frames
// are discarded until a keyframe of the target. Callers hold f.mu.
func (f *forwarder) overflow() {
	f.abortPend(wire.VideoResetCongestion)
	clear(f.q)
	f.q, f.bytes = f.q[:0], 0
	if f.hasCur && !f.dead {
		f.resetCur(wire.VideoResetCongestion)
	}
	f.dropping, f.inOK = true, false
	f.sh.st.congested.Add(1)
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
	if f.pend != nil && (oldest.IsZero() || f.pend.key.enq.Before(oldest)) {
		// An up switch's keyframe still on its way waits too.
		oldest = f.pend.key.enq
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
	// The largest that sends within the viewer's cap, else the largest
	// that sends.
	for _, from := range []int{f.capLayer, 0} {
		for l := from; l < f.sh.clientLayers; l++ {
			if active&bit(l) != 0 {
				f.target = l
				f.targetT = f.clampT(l, fitTemporal(&f.sh.layers[l], f.est.est, 1, true))
				return act{keyframes: bit(l)}
			}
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
	stepped, unmade := true, false
	switch {
	case f.layer >= 0 && f.target < f.layer:
		f.target, f.targetT = f.layer, f.maxT
		unmade = true
	case f.target == f.layer && f.maxT > f.floorT(f.layer, now):
		f.maxT--
		f.targetT = f.maxT
		f.purgeAbove()
	case f.target != f.layer && f.targetT > f.floorT(f.target, now):
		f.targetT--
	case f.below(f.target, now):
		f.target++
		f.targetT = f.clampT(f.target, fitTemporal(&f.sh.layers[f.target], f.est.est, 1, true))
		a.keyframes = f.keyBit(f.target)
	default:
		stepped = false
	}
	if !stepped {
		return a
	}
	f.sh.st.stepsDown.Add(1)
	f.link.down(now)
	// The first down step soon after an up step is that probe failing: the
	// next one waits twice as long. Further steps down are the link getting
	// worse, not the probe failing again (counting them took the wait from
	// 20 s to 40 s for a viewer whose link went 2M -> 600k right after a
	// probe, and it stayed on 640x360 for 24 s after the link came back).
	// A probe abandoned before the switch was made (its keyframe did not
	// get through in time, make before break) cost the viewer nothing: it
	// doubles the wait only up to twice the calm period. (Doubling on to
	// 20 s, a probe that failed just before the link came back held the
	// 600k -> 20M recovery of e2e-screenshare-net 20 s + the 10 s of the
	// next rung, past its 30 s budget,.)
	if !f.lastUp.IsZero() && now.Sub(f.lastUp) < f.tun.UpRetryWindow && f.lastDown.Before(f.lastUp) {
		if unmade {
			f.upWait = max(f.upWait, min(2*f.upWait, 2*f.tun.UpStable))
		} else {
			f.upWait = min(2*f.upWait, f.tun.UpMaxWait)
		}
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
// it is paused; with an estimate measured within Tuning.EstimateMaxAge,
// only when it is Tuning.UpHeadroom times the next rung's need. Callers
// hold f.mu.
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
	if !f.est.fresh(now, f.tun.EstimateMaxAge) {
		// Not measured lately: the link has had room (a full one refreshes
		// the estimate, see estimator), maybe more than when it was
		// measured. Only a probe tells.
		est = 0
	}
	if f.maxT < f.topT(f.layer) {
		if est > 0 && need(l, f.maxT+1)*f.tun.UpHeadroom > est {
			return a
		}
		if !f.link.tryUp(now, calm, f.upWait, f.tun.UpLinkGap) {
			return a
		}
		f.maxT++
		f.targetT = f.maxT
	} else {
		next := f.layer - 1
		if next < f.capLayer || (next < f.sh.clientLayers && active&bit(next) == 0) {
			return a
		}
		t := fitTemporal(&f.sh.layers[next], est, f.tun.UpHeadroom, false)
		if t < 0 {
			return a
		}
		t = f.clampT(next, t)
		if t < f.floorT(next, now) {
			// A camera goes up a layer only at a frame rate it would not
			// leave that layer for at once.
			return a
		}
		if !f.link.tryUp(now, calm, f.upWait, f.tun.UpLinkGap) {
			return a
		}
		f.target, f.targetT = next, t
		a.keyframes = f.keyBit(next)
	}
	f.lastUp = now
	f.sh.st.stepsUp.Add(1)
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
	defer f.unlock()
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
	f.syncPend()
	f.tcHeld = f.layer == tc && !f.stopped
	return f.tcHeld
}

// estimate is the viewer's bandwidth estimate (0: none yet).
func (f *forwarder) estimate() float64 {
	f.mu.Lock()
	defer f.unlock()
	return f.est.est
}

// tcWant is the transcoder bitrate this viewer can take: transcodeShare of
// its estimate, at most its cap's MaxBitrate (0: no opinion).
func (f *forwarder) tcWant() float64 {
	f.mu.Lock()
	defer f.unlock()
	w := f.est.est * transcodeShare
	if c := float64(f.cap.MaxBitrate); c > 0 && (w <= 0 || c < w) {
		w = c
	}
	return w
}

func (f *forwarder) state() ViewerState {
	f.mu.Lock()
	defer f.unlock()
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
		f.unlock()
		return
	}
	f.stopped = true
	f.abortPend(wire.VideoResetEnded)
	for _, s := range f.retire {
		s.CancelWrite(transport.StreamErrorCode(wire.VideoResetEnded))
	}
	f.retire = nil
	clear(f.q)
	f.q, f.bytes = nil, 0
	f.resetCur(wire.VideoResetEnded)
	var a act
	f.holdTC(&a)
	f.unlock()
	close(f.done)
	f.sh.apply(f, a)
}

// next waits for the next item; false once stopped. For a frame it marks
// the forwarder writing (queue delay counts from its enqueue time). Waiting
// for one ends the estimator's run of back-to-back writes.
func (f *forwarder) next() (it item, ok bool) {
	f.mu.Lock()
	for (len(f.q) == 0 || len(f.retire) > 0) && !f.stopped {
		if len(f.q) == 0 {
			f.est.breakRun()
		}
		if len(f.retire) > 0 {
			// Streams an up switch ended: FIN them here, where no write
			// to them can be under way.
			old := f.retire
			f.retire = nil
			f.unlock()
			for _, s := range old {
				_ = s.Close()
			}
			f.mu.Lock()
			continue
		}
		f.unlock()
		select {
		case <-f.wake:
		case <-f.done:
		}
		f.mu.Lock()
	}
	if f.stopped {
		f.unlock()
		return item{}, false
	}
	it = f.q[0]
	f.q[0] = item{}
	f.q = f.q[1:]
	f.bytes -= len(it.frame.Data)
	if !it.end {
		f.writing, f.writingEnq = true, it.enq
	}
	f.unlock()
	return it, true
}

func (f *forwarder) run() {
	hdr := make([]byte, 0, wire.VideoFrameHeaderMax)
	for {
		it, ok := f.next()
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
			f.unlock()
			continue
		}
		if it.frame.Keyframe && (!f.hasCur || it.layer != f.curLayer || it.gop != f.curGOP) {
			if !f.open(it.layer, it.gop) {
				f.doneWriting(0, time.Time{})
				continue
			}
		}
		f.mu.Lock()
		s := f.cur
		if s == nil || f.dead || it.layer != f.curLayer || it.gop != f.curGOP {
			f.unlock()
			f.doneWriting(0, time.Time{})
			continue
		}
		f.unlock()
		hdr = wire.AppendVideoFrameHeader(hdr[:0], len(it.frame.Data), it.frame.Flags(), it.frame.TS)
		start := time.Now()
		ok = f.write(s, hdr, it.frame.Data)
		var n int
		if ok {
			n = len(hdr) + len(it.frame.Data)
		}
		f.doneWriting(n, start)
	}
}

// doneWriting ends a frame's write: n bytes since start (0: none written,
// which ends the estimator's run).
func (f *forwarder) doneWriting(n int, start time.Time) {
	end := time.Now()
	skip := f.sampleSkip()
	f.mu.Lock()
	defer f.unlock()
	f.writing = false
	if n == 0 || f.pend != nil {
		f.est.breakRun()
		return
	}
	f.est.write(n, start, end, skip, f.tun.SampleBytes)
}

// sampleSkip is how long a run of back-to-back writes goes before its
// writes count in the estimate: Tuning.SampleSkip, or two of the viewer's
// round trips when that is longer (the sink's RTT, its least one when the
// transport can tell).
func (f *forwarder) sampleSkip() time.Duration {
	skip := f.tun.SampleSkip
	if r, ok := f.sink.(interface{ RTT() time.Duration }); ok {
		skip = max(skip, 2*r.RTT())
	}
	return skip
}

// lost handles a viewer stream that could not be opened or written (a
// deadline, the viewer stopping the stream, the session ending): the GOP
// is lost, the viewer steps down and a keyframe of its target is asked
// for. Callers hold f.mu; the returned act is applied after unlocking.
func (f *forwarder) lost() act {
	f.dropping, f.inOK = true, false
	f.abortPend(wire.VideoResetCongestion)
	clear(f.q)
	f.q, f.bytes = f.q[:0], 0
	f.sh.st.congested.Add(1)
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
	f.unlock()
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
	f.unlock()
	if old != nil {
		_ = old.Close()
	}
	s, err := f.sink.OpenVideoStream(f.sh.kind)
	f.mu.Lock()
	if err != nil {
		var a act
		if !f.stopped && f.curLayer == layer && f.curGOP == gop && !f.dead {
			f.dead = true
			a = f.lost()
		}
		f.unlock()
		f.sh.apply(f, a)
		return false
	}
	if f.stopped || f.curLayer != layer || f.curGOP != gop || f.dead {
		f.unlock()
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
	f.unlock()
	h := wire.VideoHeader{Sender: uint32(f.sh.sender), ShareID: f.sh.id, Layer: uint8(layer), GOP: f.sh.nextDownGOP(f.viewer)}
	return f.write(s, wire.AppendVideoDownHeader(nil, h))
}
