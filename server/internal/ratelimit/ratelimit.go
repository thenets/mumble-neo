// Package ratelimit provides token buckets: a single Bucket (per-session
// text and plugin message limits) and Keyed, a set of buckets by key with
// idle eviction (per-IP CONNECT limits).
//
// Wave 2 (agent 8: state/ session/ ratelimit/) owns this package.
package ratelimit

import "time"

// Bucket allows Rate events per second with bursts of Burst. Not safe for
// concurrent use (each owner uses its own).
type Bucket struct {
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
}

// New returns a full bucket.
func New(rate float64, burst int) *Bucket {
	return &Bucket{rate: rate, burst: float64(burst), tokens: float64(burst)}
}

// Allow consumes one token at now if available.
func (b *Bucket) Allow(now time.Time) bool { return b.AllowN(now, 1) }

// AllowN consumes n tokens at now if available.
func (b *Bucket) AllowN(now time.Time, n int) bool {
	panic("ratelimit.Bucket.AllowN: unimplemented (Wave 2)")
}

// Keyed is a concurrency-safe map of buckets keyed by K; buckets idle for
// longer than TTL are evicted.
type Keyed[K comparable] struct {
	rate  float64
	burst int
	ttl   time.Duration
}

// NewKeyed returns an empty Keyed limiter.
func NewKeyed[K comparable](rate float64, burst int, ttl time.Duration) *Keyed[K] {
	return &Keyed[K]{rate: rate, burst: burst, ttl: ttl}
}

// Allow consumes one token from key's bucket at now.
func (k *Keyed[K]) Allow(key K, now time.Time) bool {
	panic("ratelimit.Keyed.Allow: unimplemented (Wave 2)")
}
