package video

import (
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/wire"
)

// item is one queued frame of gop, or (end) the end of that GOP: FIN when
// code is 0, else a reset with code.
type item struct {
	gop   uint32
	frame wire.VideoFrame
	end   bool
	code  uint32
}

// forwarder delivers one share to one viewer: a byte-bounded queue filled
// by push (never blocking) and drained by run onto one 0x14 stream per GOP.
//
// A keyframe arriving while frames of the previous GOP are still queued
// drops them and resets that GOP's stream with 0x11. A frame that does not
// fit the queue drops everything queued, resets the current stream with
// 0x12, discards frames until the next keyframe and asks for one. Either
// reset interrupts a write blocked on the viewer.
type forwarder struct {
	sh     *share
	viewer model.SessionID
	sink   Sink
	limit  int
	wake   chan struct{}
	done   chan struct{}

	mu    sync.Mutex
	q     []item
	bytes int
	// dropping: discard frames until the next keyframe (a new viewer, or
	// after an overflow).
	dropping bool
	stopped  bool
	// cur is the open stream of GOP curGOP (nil while opening, or once it
	// ended); dead means curGOP's stream was reset, so the rest of curGOP
	// is dropped.
	cur    transport.SendStream
	curGOP uint32
	hasGOP bool
	dead   bool
}

func newForwarder(sh *share, viewer model.SessionID, sink Sink, limit int) *forwarder {
	return &forwarder{
		sh: sh, viewer: viewer, sink: sink, limit: limit,
		wake: make(chan struct{}, 1), done: make(chan struct{}),
		dropping: true,
	}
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

// push queues it without blocking.
func (f *forwarder) push(it item) {
	f.mu.Lock()
	if f.stopped {
		f.mu.Unlock()
		return
	}
	if it.end {
		f.q = append(f.q, it)
		f.mu.Unlock()
		f.signal()
		return
	}
	if it.frame.Keyframe {
		behind := false
		kept := f.q[:0]
		for _, q := range f.q {
			if q.gop < it.gop {
				behind = behind || !q.end
				f.bytes -= len(q.frame.Data)
				continue
			}
			kept = append(kept, q)
		}
		clear(f.q[len(kept):])
		f.q = kept
		if behind && f.hasGOP && f.curGOP < it.gop && !f.dead {
			f.resetCur(wire.VideoResetSuperseded)
			f.sh.r.stats.superseded.Add(1)
		}
		f.dropping = false
	} else if f.dropping {
		f.mu.Unlock()
		return
	}
	n := len(it.frame.Data)
	if f.bytes+n > f.limit && len(f.q) > 0 {
		clear(f.q)
		f.q, f.bytes = f.q[:0], 0
		if f.hasGOP && !f.dead {
			f.resetCur(wire.VideoResetCongestion)
		}
		f.dropping = true
		f.mu.Unlock()
		f.sh.r.stats.congested.Add(1)
		f.sh.ask()
		return
	}
	f.q = append(f.q, it)
	f.bytes += n
	f.mu.Unlock()
	f.signal()
}

func (f *forwarder) signal() {
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// stop ends the forwarder: the open stream is reset with 0x13.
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
	f.mu.Unlock()
	close(f.done)
}

// next waits for the next item; false once stopped.
func (f *forwarder) next() (item, bool) {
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
		return item{}, false
	}
	it := f.q[0]
	f.q[0] = item{}
	f.q = f.q[1:]
	f.bytes -= len(it.frame.Data)
	f.mu.Unlock()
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
			if f.hasGOP && f.curGOP == it.gop && f.cur != nil {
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
		if it.frame.Keyframe && (!f.hasGOP || it.gop != f.curGOP) {
			if !f.open(it.gop) {
				continue
			}
		}
		f.mu.Lock()
		s := f.cur
		if s == nil || f.dead || it.gop != f.curGOP {
			f.mu.Unlock()
			continue
		}
		f.mu.Unlock()
		hdr = wire.AppendVideoFrameHeader(hdr[:0], len(it.frame.Data), it.frame.Keyframe, it.frame.TS)
		if !f.write(s, hdr, it.frame.Data) {
			continue
		}
	}
}

// write writes bufs to s; on failure (a deadline, the viewer stopping the
// stream, the session ending) the GOP is lost: s is reset with 0x12 unless
// push or stop already reset it, and a keyframe is asked for.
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
	ours := f.cur == s
	if ours {
		f.resetCur(wire.VideoResetCongestion)
		f.dropping = true
	}
	f.mu.Unlock()
	if ours {
		f.sh.r.stats.congested.Add(1)
		f.sh.ask()
	}
	return false
}

// open finishes the previous GOP's stream (FIN) and opens gop's, writing a
// header built from the relay's own state. false when the GOP is lost (the
// open or the header write failed, or a reset overtook it).
func (f *forwarder) open(gop uint32) bool {
	f.mu.Lock()
	old := f.cur
	f.cur, f.curGOP, f.hasGOP, f.dead = nil, gop, true, false
	f.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	s, err := f.sink.OpenVideoStream()
	f.mu.Lock()
	if err != nil {
		lost := !f.stopped && f.curGOP == gop && !f.dead
		if lost {
			f.dead, f.dropping = true, true
		}
		f.mu.Unlock()
		if lost {
			f.sh.r.stats.congested.Add(1)
			f.sh.ask()
		}
		return false
	}
	if f.stopped || f.curGOP != gop || f.dead {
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
	return f.write(s, wire.AppendVideoDownHeader(nil, wire.VideoHeader{Sender: uint32(f.sh.sender), ShareID: f.sh.id, GOP: gop}))
}
