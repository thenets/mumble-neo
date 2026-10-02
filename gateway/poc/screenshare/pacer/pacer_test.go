package pacer

import (
	"testing"
	"time"
)

// serverBucket is an independent reimplementation of murmur's LeakyBucket,
// transcribed from src/murmur/ServerUser.cpp at v1.5.901:
//
//	drain     = elapsedMs * tokensPerSec / 1000
//	limit     = currentTokens + tokens > maxTokens
//	if !limit { currentTokens += tokens }
//
// It exists so the pacer is checked against the algorithm rather than against my
// own reading of it. If the two ever disagree, one of them is wrong and the
// property test below says so.
type serverBucket struct {
	tokensPerSec int
	maxTokens    int
	current      int
	lastMs       int64
}

func newServerBucket(tokensPerSec, maxTokens int) *serverBucket {
	return &serverBucket{tokensPerSec: tokensPerSec, maxTokens: maxTokens}
}

func (b *serverBucket) send(nowMs int64) bool {
	drain := int((nowMs - b.lastMs) * int64(b.tokensPerSec) / 1000)

	// The timer is only restarted when at least one token drained. This is not
	// an optimisation, it is the documented behaviour: murmur notes that
	// restarting unconditionally can reach a state where the bucket never refills,
	// because each individual interval is too short to yield a token. An earlier
	// version of this double restarted every call and disagreed with the pacer,
	// which is how the pacer's accumulating remainder was confirmed to be right.
	if drain > 0 {
		b.lastMs = nowMs
	}

	b.current -= drain
	if b.current < 0 {
		b.current = 0
	}
	if b.current+1 > b.maxTokens {
		return false
	}
	b.current++
	return true
}

const (
	defaultLimit = 4  // murmur's pluginmessagelimit
	defaultBurst = 15 // murmur's pluginmessageburst
)

// TestPacerAgreesWithServerBucket walks a scripted send schedule through both
// implementations and requires identical accept/reject decisions.
func TestPacerAgreesWithServerBucket(t *testing.T) {
	// A schedule that bursts hard, then sustains, then idles and bursts again.
	// Timestamps in milliseconds.
	schedule := []int64{0, 0, 0, 0, 10, 200, 250, 250, 250, 250, 250, 300, 500, 500, 1000, 1000, 1005}

	server := newServerBucket(defaultLimit, defaultBurst)
	var clock time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return clock })

	for i, ms := range schedule {
		clock = time.Unix(0, 0).Add(time.Duration(ms) * time.Millisecond)

		want := server.send(ms)
		got := p.Allow()
		if got != want {
			t.Errorf("send %d at %dms: pacer said %v, server would say %v", i, ms, got, want)
		}
	}
}

// TestPacerPermitsInitialBurst pins the behaviour that surprised me while reading
// the server: the bucket starts EMPTY and fills by spending, so the first message
// is accepted and up to `burst` can go out back to back from cold.
func TestPacerPermitsInitialBurst(t *testing.T) {
	var clock time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return clock })

	for i := 0; i < defaultBurst; i++ {
		if !p.Allow() {
			t.Fatalf("send %d of the initial burst was refused", i)
		}
	}
	if p.Allow() {
		t.Errorf("send %d was allowed, but the burst ceiling is %d", defaultBurst+1, defaultBurst)
	}
}

// TestPacerRefillsOverTime is the ordinary case: after the bucket is full, one
// token returns every 1/rate seconds.
func TestPacerRefillsOverTime(t *testing.T) {
	var now time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return now })

	// Drain the bucket.
	for i := 0; i < defaultBurst; i++ {
		if !p.Allow() {
			t.Fatalf("burst refused early at %d", i)
		}
	}
	if p.Allow() {
		t.Fatal("bucket was not full")
	}

	// At 4 tokens/second a token returns every 250ms.
	for step := 1; step <= 4; step++ {
		now = now.Add(250 * time.Millisecond)
		if !p.Allow() {
			t.Fatalf("no token after %d quarter seconds", step)
		}
	}
	now = now.Add(100 * time.Millisecond)
	if p.Allow() {
		t.Error("token returned before 250ms had elapsed")
	}
}

// TestPacerNeverExceedsServerBudget is the property that matters: whatever
// interval the caller sends at, the pacer must never emit a frame murmur would
// have dropped. Frames dropped by the server are dropped silently, so a sender
// that outruns the limit presents as "screen sharing does not work" with nothing
// in any log to notice.
//
// The reference bucket is driven only on the sends the pacer permits, which is
// what the real server sees. Its arithmetic depends on absolute elapsed time, not
// on how often it is polled, so feeding it lazily is faithful.
func TestPacerNeverExceedsServerBudget(t *testing.T) {
	// Send intervals spanning "as fast as possible" to far below the limit. The
	// sub-250ms ones are the interesting cases, because they are what outrun a
	// 4/s budget.
	cadences := []time.Duration{
		0,                      // unbounded: caller spins
		time.Millisecond,       // 1000/s
		10 * time.Millisecond,  // 100/s
		50 * time.Millisecond,  // 20/s
		100 * time.Millisecond, // 10/s
		125 * time.Millisecond, // 8/s
		200 * time.Millisecond, // 5/s
		249 * time.Millisecond, // just under 4/s
		250 * time.Millisecond, // exactly 4/s
		1 * time.Second,
	}

	const window = 10 * time.Second

	for _, cadence := range cadences {
		var now time.Time
		p := New(defaultLimit, defaultBurst, func() time.Time { return now })
		server := newServerBucket(defaultLimit, defaultBurst)

		var serverMs int64
		emitted, suppressed := 0, 0

		// Step at 10ms granularity, which is finer than the 250ms refill period.
		for elapsedMs := int64(0); elapsedMs < window.Milliseconds(); elapsedMs += 10 {
			now = now.Add(10 * time.Millisecond)
			serverMs += 10

			// The caller's own cadence decides whether it even wants to send.
			if cadence > 0 && time.Duration(elapsedMs)*time.Millisecond%cadence != 0 {
				continue
			}

			if !p.Allow() {
				suppressed++
				continue
			}
			emitted++
			if !server.send(serverMs) {
				t.Fatalf("cadence %v at %dms: pacer emitted a frame the server would drop",
					cadence, elapsedMs)
			}
		}

		if emitted == 0 {
			t.Errorf("cadence %v: pacer suppressed everything", cadence)
		}
		// A cadence at or below the limit should be passed through untouched,
		// which is what makes the pacer invisible in the common case.
		if cadence >= time.Second && suppressed != 0 {
			t.Errorf("cadence %v: suppressed %d frames despite being well under the limit",
				cadence, suppressed)
		}
	}
}

// TestPacerSustainsExactlyTheConfiguredRate checks long-run throughput, which is
// the number that decides whether screen sharing is watchable.
//
// Both clocks are driven from a single counter. An earlier version passed the
// loop variable to the server bucket while advancing the pacer's clock
// separately, and the resulting one-millisecond skew produced a spurious
// disagreement.
func TestPacerSustainsExactlyTheConfiguredRate(t *testing.T) {
	// time.Unix takes a nanosecond offset, so the milliseconds have to be scaled
	// explicitly. Getting this wrong made the clock advance a microsecond per
	// step and the pacer look permanently empty.
	var clockMs int64
	p := New(defaultLimit, defaultBurst, func() time.Time {
		return time.Unix(0, clockMs*int64(time.Millisecond)).UTC()
	})
	server := newServerBucket(defaultLimit, defaultBurst)

	const windowSeconds = 10
	emitted := 0
	for clockMs = 0; clockMs < windowSeconds*1000; clockMs++ {
		if !p.Allow() {
			continue
		}
		emitted++
		if !server.send(clockMs) {
			t.Fatalf("pacer emitted at %dms and the server would have dropped it", clockMs)
		}
	}

	// Burst plus the sustained rate. Assert a band rather than an exact figure:
	// this is a throughput check, not an arithmetic identity.
	want := float64(defaultBurst) + float64(defaultLimit)*windowSeconds
	if float64(emitted) < want*0.85 || float64(emitted) > want*1.15 {
		t.Errorf("emitted %d frames in %ds, want roughly %.0f (burst %d + %d/s)",
			emitted, windowSeconds, want, defaultBurst, defaultLimit)
	}
}

func TestPacerClampsNonsenseConfiguration(t *testing.T) {
	// murmur itself forces these to at least 1, and a zero would otherwise
	// divide by zero or deadlock the refill arithmetic.
	for _, tc := range []struct{ limit, burst int }{{0, 15}, {4, 0}, {-1, -1}, {1, 1}} {
		p := New(tc.limit, tc.burst, func() time.Time { return time.Time{} })
		if p.Limit() < 1 {
			t.Errorf("New(%d, %d) kept limit %d, want at least 1", tc.limit, tc.burst, p.Limit())
		}
		if p.Burst() < 1 {
			t.Errorf("New(%d, %d) kept burst %d, want at least 1", tc.limit, tc.burst, p.Burst())
		}
	}
}

// TestPacerIsConcurrencySafe is run under -race. The browser sends frames from a
// timer and the encoder goroutine drains them, so Allow can be called from more
// than one place in the real relay.
func TestPacerIsConcurrencySafe(t *testing.T) {
	var clock time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return clock })

	done := make(chan struct{})
	for i := 0; i < 8; i++ {
		go func() {
			defer func() { done <- struct{}{} }()
			for j := 0; j < 200; j++ {
				p.Allow()
			}
		}()
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}

// TestAllowNReservesOrDeclines covers the all-or-nothing frame send. Sending the
// first chunk of a frame and then being refused the rest leaves the receiver
// holding a partial frame forever, which costs a whole frame's worth of rate
// budget for nothing. So a frame is only started if every one of its chunks fits.
func TestAllowNReservesOrDeclines(t *testing.T) {
	var clock time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return clock })

	if !p.AllowN(3) {
		t.Fatal("a 3 chunk frame should fit a fresh bucket")
	}
	// The bucket starts empty and fills by spending, so three reservations leave
	// three tokens, not burst-3.
	if p.Tokens() != 3 {
		t.Errorf("tokens after reserving 3 = %d, want 3", p.Tokens())
	}

	// Spend the bucket down to full.
	spent := 0
	for p.Allow() {
		spent++
		if spent > defaultBurst*2 {
			t.Fatal("Allow never stopped returning true")
		}
	}
	if p.Tokens() != defaultBurst {
		t.Errorf("tokens at capacity = %d, want %d", p.Tokens(), defaultBurst)
	}

	// Nothing more fits, and a refusal must not consume anything.
	if p.AllowN(1) {
		t.Error("AllowN(1) succeeded with a full bucket")
	}
	if p.Tokens() != defaultBurst {
		t.Errorf("a declined AllowN consumed tokens: %d left, want %d", p.Tokens(), defaultBurst)
	}
}

// AllowN(0) is a no-op and always allowed, so callers need not special-case an
// empty frame.
func TestAllowNOfZeroAlwaysSucceeds(t *testing.T) {
	var clock time.Time
	p := New(defaultLimit, 1, func() time.Time { return clock })
	if !p.AllowN(0) {
		t.Error("AllowN(0) returned false")
	}
}

// AllowN must not hand out a reservation the server could not honour, which is
// the whole point of the property.
func TestAllowNNeverExceedsServerBudget(t *testing.T) {
	var clock time.Time
	p := New(defaultLimit, defaultBurst, func() time.Time { return clock })
	server := newServerBucket(defaultLimit, defaultBurst)
	serverMs := int64(0)

	reserved := 0
	for ms := int64(0); ms < 5000; ms += 10 {
		clock = clock.Add(10 * time.Millisecond)
		serverMs += 10

		if p.AllowN(2) {
			reserved += 2
			for i := 0; i < 2; i++ {
				if !server.send(serverMs) {
					t.Fatalf("at %dms: AllowN reserved a chunk the server would drop", serverMs)
				}
			}
		}
	}
	if reserved == 0 {
		t.Error("AllowN never reserved anything")
	}
}
