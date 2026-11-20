package camera

import "math"

const (
	// FrameOverhead is what the server counts per frame on top of its VP9
	// bytes (wire.VideoFrameHeaderMax; encoder.ts FRAME_OVERHEAD).
	FrameOverhead = 10
	// BucketWindowMs: the server's burst is a second, or one largest frame
	// when that is more.
	BucketWindowMs = 1000
	// DefaultMaxFrameBytes is the frame limit when the server announces none
	// (web/src/video/framing.ts DEFAULT_MAX_FRAME_BYTES); HardMaxFrameBytes
	// the most ever accepted.
	DefaultMaxFrameBytes = 1 << 20
	HardMaxFrameBytes    = 4 << 20
)

// FrameLimit is the largest frame accepted under a server's max_frame_bytes
// (framing.ts frameLimit).
func FrameLimit(maxFrameBytes int) int {
	if maxFrameBytes <= 0 {
		return DefaultMaxFrameBytes
	}
	return min(maxFrameBytes, HardMaxFrameBytes)
}

// Bucket is the server's per-camera video bucket
// (server/internal/video/up.go), mirrored by the sender a little stricter
// (95% of the rate, 75% of the burst) so the server never resets a GOP for
// it (encoder.ts ShareBucket). Tokens are bytes and may go below 0.
type Bucket struct {
	Rate     float64 // bytes per ms
	Capacity float64
	tokens   float64
	last     float64
	started  bool
}

// NewBucket mirrors a bucket of bitsPerSecond and a burst of a second or
// one maxFrameBytes frame, at the given rate and burst factors.
func NewBucket(bitsPerSecond, maxFrameBytes int, rateFactor, burstFactor float64) *Bucket {
	bpms := float64(bitsPerSecond) / 8 / 1000
	window := math.Max(BucketWindowMs, float64(maxFrameBytes+FrameOverhead)/bpms+1)
	b := &Bucket{Rate: bpms * rateFactor, Capacity: bpms * window * burstFactor}
	b.tokens = b.Capacity
	return b
}

func (b *Bucket) refill(now float64) {
	if b.started && now > b.last {
		b.tokens = math.Min(b.Capacity, b.tokens+(now-b.last)*b.Rate)
	}
	if !b.started || now > b.last {
		b.last, b.started = now, true
	}
}

// Level is the tokens now (bytes).
func (b *Bucket) Level(now float64) float64 {
	b.refill(now)
	return b.tokens
}

// Take: a frame of n bytes (overhead included) went out.
func (b *Bucket) Take(n int, now float64) {
	b.refill(now)
	b.tokens -= float64(n)
}
