package voice

import (
	"sync"
	"time"
)

// PacketOverhead is the per-frame allowance, in bytes, added to the voice
// body when charging the bandwidth bucket: roughly IPv4/UDP + QUIC short
// header + DATAGRAM frame + AEAD tag. It plays the role of murmur's per
// packet overhead, so max_bandwidth means "on the wire", not "Opus bits".
const PacketOverhead = 40

// BucketWindow is how much traffic at the full rate the bucket holds: a
// sender may burst this far ahead of max_bandwidth (network clumping) but
// not sustain more than the rate.
const BucketWindow = 500 * time.Millisecond

// startEpoch anchors monoNow so it reads the monotonic clock.
var startEpoch = time.Now()

func monoNow() int64 { return int64(time.Since(startEpoch)) }

// Bucket is a per-sender bandwidth token bucket in bytes, sized from
// max_bandwidth (bits per second, including PacketOverhead per frame). It
// starts full. Safe for concurrent use (datagram and fallback readers).
type Bucket struct {
	mu sync.Mutex
	// tokens and capacity are in byte-nanoseconds-per-second units: one byte
	// is 1e9 units, so refill is exactly rate*elapsedNanos with no division.
	tokens   int64
	capacity int64
	rate     int64 // bytes per second; 0 = unlimited
	last     int64 // monotonic ns of the last refill
	window   int64 // ns of traffic at the full rate the bucket holds
	started  bool
}

// NewBucket returns a bucket allowing bitsPerSecond (0 = unlimited) with a
// BucketWindow burst.
func NewBucket(bitsPerSecond uint32) *Bucket {
	return NewBucketWindow(bitsPerSecond, BucketWindow)
}

// NewBucketWindow is NewBucket with its own burst window (screen share video
// allows a whole second, a keyframe being much larger than the mean frame).
func NewBucketWindow(bitsPerSecond uint32, window time.Duration) *Bucket {
	b := &Bucket{window: int64(window)}
	b.setRate(bitsPerSecond)
	b.tokens = b.capacity
	return b
}

func (b *Bucket) setRate(bitsPerSecond uint32) {
	if b.window == 0 {
		b.window = int64(BucketWindow)
	}
	b.rate = int64(bitsPerSecond) / 8
	b.capacity = b.rate * b.window // bytes/s * ns = byte-units
	if b.tokens > b.capacity {
		b.tokens = b.capacity
	}
}

// SetRate changes the allowance, keeping the current fill (clamped).
func (b *Bucket) SetRate(bitsPerSecond uint32) {
	b.mu.Lock()
	b.setRate(bitsPerSecond)
	b.mu.Unlock()
}

// Allow reports whether a packet of n bytes fits now, consuming tokens if so.
func (b *Bucket) Allow(n int, now time.Time) bool {
	return b.allow(n, int64(now.Sub(startEpoch)))
}

// allow is Allow on the monotonic nanosecond clock the router uses.
func (b *Bucket) allow(n int, now int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.rate == 0 {
		return true
	}
	if !b.started {
		b.started, b.last = true, now
	}
	if dt := now - b.last; dt > 0 {
		// Cap dt before multiplying so a long-idle bucket cannot overflow.
		if dt > b.window {
			dt = b.window
		}
		b.tokens += b.rate * dt
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.last = now
	}
	cost := int64(n) * int64(time.Second)
	if cost > b.tokens {
		return false
	}
	b.tokens -= cost
	return true
}
