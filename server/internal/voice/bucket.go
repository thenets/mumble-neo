package voice

import "time"

// Wave 1 (agent 5: voice) owns this file.

// Bucket is a per-sender bandwidth token bucket in bytes, sized from
// max_bandwidth (bits per second, including a fixed per-packet overhead
// allowance). Safe for concurrent use (datagram and fallback readers).
type Bucket struct {
	_ [0]func() // not comparable; fields are Wave 1's
}

// NewBucket returns a bucket allowing bitsPerSecond.
func NewBucket(bitsPerSecond uint32) *Bucket { return &Bucket{} }

// Allow reports whether a packet of n bytes fits now, consuming tokens if so.
func (b *Bucket) Allow(n int, now time.Time) bool {
	panic("voice.Bucket.Allow: unimplemented (Wave 1)")
}
