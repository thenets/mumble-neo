package netimpair

import (
	"sync"
	"time"
)

// DefaultQueueDelay is the bottleneck queue's bound when Config.QueueDelay is
// zero: about what a typical home router or cable modem buffers on its
// uplink/downlink before it starts dropping.
const DefaultQueueDelay = 250 * time.Millisecond

// shaper is one direction of a bottleneck link: a FIFO that serialises
// packets onto the wire at a fixed bit rate, with a bounded queue in front.
//
// This is what a slow access link actually is, and what Config.Bandwidth is
// not. Delaying every packet by size/rate on its own lets a burst of N packets
// all arrive after one packet's serialisation time, so a sender can push any
// rate through it and only sees extra latency. Here packets wait behind each
// other: the link is busy until the previous packet's last bit has left, the
// queue grows while the sender is faster than the link, and once the queue
// holds more than the bound worth of data new packets are tail-dropped. That
// is the signal congestion control reacts to, and the one a video stream that
// is too big for a viewer's link runs into in the field.
//
// The queue is not held as a list: since it is FIFO, the time the link
// becomes idle (busyUntil) says everything about it. A packet's queueing
// delay is busyUntil - now, and its departure is busyUntil (or now, on an
// idle link) plus its own serialisation time.
//
// The rate and the bound can change while packets flow (set): what is
// already queued keeps the departure time it was given, the way bits already
// in a modem's buffer still leave, and every packet admitted after the
// change is serialised at the new rate behind them. A change drops nothing
// that is queued; a lower bound only refuses new packets until the queue has
// drained below it.
type shaper struct {
	mu sync.Mutex
	// bytesPerSec is the link rate; zero means unlimited: packets pass
	// untouched and uncounted.
	bytesPerSec float64
	// limit bounds the queueing delay a packet may meet; beyond it, tail drop.
	limit     time.Duration
	busyUntil time.Time

	passed   uint64
	bytes    uint64
	dropped  uint64
	maxQueue time.Duration
}

// newShaper returns a shaper for bitsPerSec (0: unlimited, until set says
// otherwise).
func newShaper(bitsPerSec int64, limit time.Duration) *shaper {
	s := &shaper{}
	s.set(bitsPerSec, limit)
	return s
}

// set changes the link's rate (0: unlimited) and queue bound (0: the
// default) from now on; see shaper for what happens to the queue.
func (s *shaper) set(bitsPerSec int64, limit time.Duration) {
	if limit <= 0 {
		limit = DefaultQueueDelay
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bytesPerSec = float64(max(bitsPerSec, 0)) / 8
	s.limit = limit
}

// serialisation is how long size bytes occupy the link (s.mu held, a rate set).
func (s *shaper) serialisation(size int) time.Duration {
	return time.Duration(float64(size) / s.bytesPerSec * float64(time.Second))
}

// admit queues a packet of size bytes arriving at now. It returns the time
// the packet's last bit leaves the link, or ok=false when the queue is full
// and the packet is tail-dropped.
func (s *shaper) admit(now time.Time, size int) (depart time.Time, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bytesPerSec <= 0 {
		return now, true
	}
	start := s.busyUntil
	if start.Before(now) {
		start = now
	}
	queued := start.Sub(now)
	if queued > s.limit {
		s.dropped++
		return time.Time{}, false
	}
	if queued > s.maxQueue {
		s.maxQueue = queued
	}
	s.busyUntil = start.Add(s.serialisation(size))
	s.passed++
	s.bytes += uint64(size)
	return s.busyUntil, true
}

// reserve is admit for a stream that must not lose data (TCP): instead of a
// tail drop it reports how long to wait before trying again, which pushes back
// on the reader the way a full router queue pushes back on a TCP sender.
func (s *shaper) reserve(now time.Time, size int) (depart time.Time, wait time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bytesPerSec <= 0 {
		return now, 0
	}
	start := s.busyUntil
	if start.Before(now) {
		start = now
	}
	queued := start.Sub(now)
	if queued > s.limit {
		return time.Time{}, queued - s.limit
	}
	if queued > s.maxQueue {
		s.maxQueue = queued
	}
	s.busyUntil = start.Add(s.serialisation(size))
	s.passed++
	s.bytes += uint64(size)
	return s.busyUntil, 0
}

// stats reports the link's counters.
func (s *shaper) stats() LinkStats {
	if s == nil {
		return LinkStats{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return LinkStats{
		RateBitsPerSec: int64(s.bytesPerSec * 8),
		Passed:         s.passed,
		Bytes:          s.bytes,
		TailDropped:    s.dropped,
		MaxQueueDelay:  s.maxQueue,
	}
}

// LinkStats counts what one direction's bottleneck did.
type LinkStats struct {
	// RateBitsPerSec is the current rate (0: unlimited, no shaper).
	RateBitsPerSec int64 `json:"rateBitsPerSec"`
	// Passed and Bytes count packets (TCP: segments) that went through.
	Passed uint64 `json:"passed"`
	Bytes  uint64 `json:"bytes"`
	// TailDropped counts UDP packets dropped because the queue was full.
	TailDropped uint64 `json:"tailDropped"`
	// MaxQueueDelay is the longest any packet waited in the queue.
	MaxQueueDelay time.Duration `json:"maxQueueDelayNs"`
}
