package camera

import "math"

// Playout is web/src/video/playout.ts: frames of a camera declared at
// PacedMinFps or more are presented on their timestamps through a small
// adaptive playout delay, so frames the network bunched (above all the TCP
// relay) still come out evenly.
//
// For each frame, d = arrival - media time (ms). A frame is due at
// media + L, where L adapts: it starts one frame interval above the first
// d; a frame that would be late (d + slack + margin > L) raises L at once,
// never beyond the fastest recent d (the floor) + maxDelay (100 ms);
// otherwise L drifts slowly (0.25 ms per frame) towards the slowest recent
// d + margin, never below the floor + one interval. At each draw the newest
// due frame is shown and older due ones are skipped.
//
// libneo uses it on encoded frames as they arrive (Push, then DueAt for the
// presentation time it hands the host); the queue half (Pick) is the
// web's, kept so the web's tests run against the same code.
type Playout[F any] struct {
	interval  float64
	maxDelay  float64
	maxQueue  int
	slack     float64
	windowMs  float64
	shrink    float64
	queue     []queued[F]
	recent    []arrival
	L         float64
	floor     float64
	LateDrops int
	onDrop    func(F)
}

type queued[F any] struct {
	f     F
	media float64
}

type arrival struct{ at, d float64 }

const (
	playoutMargin = 2
	// PacedMinFps: cameras declared at this frame rate or more are paced
	// (viewers.ts PACED_MIN_FPS).
	PacedMinFps = 15
	// PlayoutSlackMs: a frame due within this much of now is shown now.
	PlayoutSlackMs = 8
)

// PlayoutOptions as playout.ts's (0: the default).
type PlayoutOptions struct {
	IntervalMs, MaxDelayMs, SlackMs, WindowMs, ShrinkMsPerFrame float64
	MaxQueue                                                    int
	// OnDrop is called for every frame dropped from the queue (the web's
	// close()).
	OnDrop func(any)
}

// NewPlayout makes a Playout.
func NewPlayout[F any](o PlayoutOptions) *Playout[F] {
	def := func(v, d float64) float64 {
		if v > 0 {
			return v
		}
		return d
	}
	p := &Playout[F]{
		interval: o.IntervalMs,
		maxDelay: def(o.MaxDelayMs, 100),
		maxQueue: o.MaxQueue,
		slack:    def(o.SlackMs, PlayoutSlackMs),
		windowMs: def(o.WindowMs, 2000),
		shrink:   def(o.ShrinkMsPerFrame, 0.25),
		L:        math.NaN(),
	}
	if p.maxQueue <= 0 {
		p.maxQueue = 8
	}
	if o.OnDrop != nil {
		p.onDrop = func(f F) { o.OnDrop(f) }
	}
	return p
}

// SetInterval changes the frame interval (ms).
func (p *Playout[F]) SetInterval(ms float64) {
	if ms > 0 {
		p.interval = ms
	}
}

// Push takes one frame with its media time (ms) arrived at now; it reports
// whether it came after its due time even so.
func (p *Playout[F]) Push(f F, media, now float64) bool {
	late := p.Observe(media, now)
	i := len(p.queue)
	for i > 0 && p.queue[i-1].media > media {
		i--
	}
	p.queue = append(p.queue, queued[F]{})
	copy(p.queue[i+1:], p.queue[i:])
	p.queue[i] = queued[F]{f, media}
	for len(p.queue) > p.maxQueue {
		p.drop(p.queue[0].f)
		p.queue = p.queue[1:]
		p.LateDrops++
	}
	return late
}

// Observe adapts L to one frame (Push without queueing it).
func (p *Playout[F]) Observe(media, now float64) bool {
	d := now - media
	p.recent = append(p.recent, arrival{now, d})
	for len(p.recent) > 0 && now-p.recent[0].at > p.windowMs {
		p.recent = p.recent[1:]
	}
	lo, hi := math.Inf(1), math.Inf(-1)
	for _, r := range p.recent {
		lo = math.Min(lo, r.d)
		hi = math.Max(hi, r.d)
	}
	p.floor = lo
	minL := lo + math.Min(p.interval, p.maxDelay)
	maxL := lo + p.maxDelay
	if math.IsNaN(p.L) {
		p.L = d + p.interval
	}
	need := d + p.slack + playoutMargin
	if need > p.L {
		p.L = math.Min(maxL, need)
	} else {
		target := math.Min(maxL, math.Max(minL, hi+p.slack+playoutMargin))
		if p.L > target {
			p.L = math.Max(target, p.L-p.shrink)
		} else if p.L < target {
			p.L = math.Min(target, p.L+p.shrink)
		}
	}
	if p.L > maxL {
		p.L = maxL
	}
	return d > p.L
}

func (p *Playout[F]) drop(f F) {
	if p.onDrop != nil {
		p.onDrop(f)
	}
}

// DueAt is when a frame of this media time is due under the current
// latency (NaN before the first frame).
func (p *Playout[F]) DueAt(media float64) float64 { return media + p.L }

// SlackMs is how early before its due time a frame may be shown.
func (p *Playout[F]) SlackMs() float64 { return p.slack }

// Pick is the frame to draw now (ok false when none is due); older due
// frames are dropped.
func (p *Playout[F]) Pick(now float64) (F, bool) {
	n := 0
	for n < len(p.queue) && p.DueAt(p.queue[n].media) <= now+p.slack {
		n++
	}
	var zero F
	if n == 0 {
		return zero, false
	}
	take := p.queue[:n]
	for i := 0; i < n-1; i++ {
		p.drop(take[i].f)
		p.LateDrops++
	}
	f := take[n-1].f
	p.queue = p.queue[n:]
	return f, true
}

// NextDueIn is ms until the next frame is due (0: now), ok false when
// nothing is queued.
func (p *Playout[F]) NextDueIn(now float64) (float64, bool) {
	if len(p.queue) == 0 {
		return 0, false
	}
	return math.Max(0, p.DueAt(p.queue[0].media)-now), true
}

// Queued is how many frames wait.
func (p *Playout[F]) Queued() int { return len(p.queue) }

// MediaAt is the media time a frame arriving now at the path's floor would
// have (ok false before any frame).
func (p *Playout[F]) MediaAt(now float64) (float64, bool) {
	if len(p.recent) == 0 {
		return 0, false
	}
	return now - p.floor, true
}

// DelayMs is the delay added above the fastest recent frame.
func (p *Playout[F]) DelayMs() float64 {
	if math.IsNaN(p.L) {
		return 0
	}
	return math.Max(0, p.L-p.floor)
}

// Reset starts a new timeline.
func (p *Playout[F]) Reset() {
	for _, q := range p.queue {
		p.drop(q.f)
	}
	p.queue = nil
	p.recent = nil
	p.L = math.NaN()
	p.floor = 0
}
