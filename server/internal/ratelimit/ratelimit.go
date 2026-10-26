// Package ratelimit provides token buckets: a single Bucket (per-session
// control, text and plugin message limits) and Keyed, a set of buckets by
// key with idle eviction (per-IP limits).
package ratelimit

import (
	"sync"
	"time"
)

// Bucket allows Rate events per second with bursts of Burst. Not safe for
// concurrent use (each owner uses its own). A zero rate never refills; a
// Bucket with burst <= 0 allows nothing.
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

// AllowN consumes n tokens at now if available. A clock that goes backwards
// refills nothing (and does not drain the bucket).
func (b *Bucket) AllowN(now time.Time, n int) bool {
	b.refill(now)
	if float64(n) > b.tokens {
		return false
	}
	b.tokens -= float64(n)
	return true
}

// SetLimit changes the rate and burst at now. The tokens in the bucket
// stay (capped at the new burst): a change neither refills nor drains it.
func (b *Bucket) SetLimit(now time.Time, rate float64, burst int) {
	b.refill(now)
	b.rate, b.burst = rate, float64(burst)
	b.tokens = min(b.tokens, b.burst)
}

// Tokens reports the tokens available at now (for tests and stats).
func (b *Bucket) Tokens(now time.Time) float64 {
	b.refill(now)
	return b.tokens
}

func (b *Bucket) refill(now time.Time) {
	if b.last.IsZero() {
		b.last = now
		return
	}
	if dt := now.Sub(b.last); dt > 0 {
		b.tokens += dt.Seconds() * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = now
	}
}

// full reports whether the bucket is back at its burst at now (an idle
// bucket that Keyed may evict without changing behaviour).
func (b *Bucket) full(now time.Time) bool {
	b.refill(now)
	return b.tokens >= b.burst
}

// Keyed is a concurrency-safe map of buckets keyed by K; buckets idle for
// longer than TTL are evicted (only when they have refilled, so eviction
// never grants extra tokens).
type Keyed[K comparable] struct {
	rate  float64
	burst int
	ttl   time.Duration

	mu      sync.Mutex
	buckets map[K]*keyedBucket
	sweep   time.Time
}

type keyedBucket struct {
	b    *Bucket
	used time.Time
}

// NewKeyed returns an empty Keyed limiter.
func NewKeyed[K comparable](rate float64, burst int, ttl time.Duration) *Keyed[K] {
	if ttl <= 0 {
		ttl = time.Minute
	}
	return &Keyed[K]{rate: rate, burst: burst, ttl: ttl, buckets: map[K]*keyedBucket{}}
}

// Allow consumes one token from key's bucket at now.
func (k *Keyed[K]) Allow(key K, now time.Time) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if now.Sub(k.sweep) >= k.ttl {
		k.sweep = now
		for key, kb := range k.buckets {
			if now.Sub(kb.used) >= k.ttl && kb.b.full(now) {
				delete(k.buckets, key)
			}
		}
	}
	kb := k.buckets[key]
	if kb == nil {
		kb = &keyedBucket{b: New(k.rate, k.burst)}
		k.buckets[key] = kb
	}
	kb.used = now
	return kb.b.Allow(now)
}

// Len is the number of live buckets (for tests).
func (k *Keyed[K]) Len() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.buckets)
}
