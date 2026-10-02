// Package pacer keeps a screen sharer inside Mumble's plugin-message rate limit.
//
// # Why this exists
//
// Mumble drops plugin messages that exceed a per-sender rate limit, and it drops
// them *silently*: the server logs a warning, the sender is told nothing, and the
// effect a user sees is that screen sharing "sometimes doesn't work". A sender
// that emits frames on a timer will outrun the limit the moment a frame costs a
// little more to encode, and there is no error anywhere to notice.
//
// So the sender has to pace itself, and the only way to be confident it is
// correct is to pace with the same arithmetic the server uses.
//
// # The server's algorithm
//
// Transcribed from murmur's LeakyBucket, src/murmur/ServerUser.cpp at v1.5.901:
//
//	drainTokens = elapsedMilliseconds * tokensPerSec / 1000
//	current    -= drainTokens, floored at zero
//	limit       = current + tokens > maxTokens
//	if !limit { current += tokens }
//
// Two consequences are easy to get wrong, so they are pinned by tests:
//
//   - The bucket starts **empty**, not full, and fills by spending. That sounds
//     like it would delay the first frame, but the accept test is
//     `current + 1 > max`, so an empty bucket accepts immediately and a full burst
//     can go out back to back from cold.
//   - The timer is only restarted when at least one token drained. Restarting it
//     unconditionally can reach a state where the bucket never refills, because
//     each individual interval is too short to yield a token. This implementation
//     accumulates elapsed time instead, which is equivalent and cannot wedge.
package pacer

import (
	"sync"
	"time"
)

// Defaults matching murmur's own defaults: pluginmessagelimit and
// pluginmessageburst in src/murmur/Meta.cpp.
const (
	DefaultLimit = 4
	DefaultBurst = 15
)

// Pacer decides whether a frame may be sent now.
//
// Safe for concurrent use: the browser's capture timer and the encoder goroutine
// both reach it.
type Pacer struct {
	limit int
	burst int

	mu sync.Mutex
	// tokens is the same quantity the server calls m_currentTokens.
	tokens int
	// lastDrain is when tokens was last replenished.
	lastDrain time.Time
	// now is injectable so tests can drive time deterministically. In production
	// it is time.Now.
	now func() time.Time
}

// New builds a Pacer. limit is sustained messages per second and burst is how many
// may go out back to back. Values below 1 are clamped, which is also what murmur
// does, because a zero limit is a division by zero and a zero burst is a
// permanent stall.
func New(limit, burst int, now func() time.Time) *Pacer {
	if limit < 1 {
		limit = 1
	}
	if burst < 1 {
		burst = 1
	}
	if now == nil {
		now = time.Now
	}
	t := now()
	return &Pacer{
		limit:     limit,
		burst:     burst,
		lastDrain: t,
		now:       now,
	}
}

// NewDefault builds a Pacer matching murmur's stock configuration.
func NewDefault() *Pacer { return New(DefaultLimit, DefaultBurst, time.Now) }

// Allow reports whether a message may be sent now, consuming a token if so.
func (p *Pacer) Allow() bool {
	p.mu.Lock()
	defer p.mu.Unlock()

	p.refillLocked(p.now())

	if p.tokens+1 > p.burst {
		return false
	}
	p.tokens++
	return true
}

// refillLocked adds the tokens that have leaked since the last check.
//
// The arithmetic mirrors the server exactly, including the two details that are
// easy to get wrong:
//
//   - The clock is advanced ONLY when at least one token drained. murmur
//     restarts its timer on the same condition, and comments at length on why:
//     restarting unconditionally can leave the bucket permanently full of nothing,
//     because no single interval is ever long enough to yield a token.
//   - The sub-token remainder is DISCARDED when the clock advances. An earlier
//     version of this file accumulated the remainder instead, which made the pacer
//     fractionally more generous than the server and therefore emitted frames the
//     server would drop. The property test in pacer_test.go is what caught it.
func (p *Pacer) refillLocked(now time.Time) {
	elapsedMs := now.Sub(p.lastDrain).Milliseconds()
	if elapsedMs <= 0 {
		return
	}

	drain := int(elapsedMs * int64(p.limit) / 1000)
	if drain > 0 {
		p.lastDrain = now
	}

	p.tokens -= drain
	if p.tokens < 0 {
		p.tokens = 0
	}
}

// Tokens reports the current balance, for diagnostics and tests.
func (p *Pacer) Tokens() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.tokens
}

// Limit reports the sustained messages per second.
func (p *Pacer) Limit() int { return p.limit }

// Burst reports the burst ceiling.
func (p *Pacer) Burst() int { return p.burst }

// Reset returns the pacer to a fresh state. Used when a sharer restarts, so a
// stale balance from a previous session cannot delay the first frame.
func (p *Pacer) Reset() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokens = 0
	p.lastDrain = p.now()
}

// AllowN reserves n messages at once, or reserves nothing and reports false.
//
// This exists because a screen-share frame is several messages. Sending the
// first chunk and then being refused the rest leaves the receiver holding a
// partial frame that will never complete, so the whole frame's rate budget is
// spent for nothing. Reserving up front turns a partially delivered frame into a
// cleanly skipped one.
//
// The reservation is checked and consumed under the same lock as Allow, so
// concurrent callers cannot both pass the check and collectively overrun the
// server's limit.
func (p *Pacer) AllowN(n int) bool {
	if n <= 0 {
		return true
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	p.refillLocked(p.now())

	// The server's accept test is currentTokens + tokens <= maxTokens, so the
	// batch is acceptable only if every message in it fits.
	if p.tokens+n > p.burst {
		return false
	}
	p.tokens += n
	return true
}
