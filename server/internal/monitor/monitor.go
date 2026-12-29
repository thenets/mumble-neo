// Package monitor measures the running server for the admin status window
// (ServerStatusGet, docs/protocol.md "Server status"): traffic counters the
// session layer bumps with atomics on its hot paths, the process's CPU,
// memory and goroutines, the machine's load and the data directory's disk,
// all sampled into ring buffers by one goroutine once a second; probes that
// turn those samples into problems (warnings and errors with advice); and a
// log tap that keeps the last WARN and ERROR lines.
//
// Nothing here takes a lock on a voice or video hot path: those only touch
// a session's *Counters (atomic adds) and Events. The sampler takes the
// session registry's mutex once a second; Register / unregister take it
// once per session.
package monitor

import (
	"context"
	"log/slog"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
)

// Interval is how often the sampler runs.
const Interval = time.Second

// HistoryLen is how many samples the histories keep (one minute).
const HistoryLen = 60

// longEvery samples go into the long histories (heap, goroutines) the
// leak probes read: one per 10 s, 30 minutes.
const (
	longEvery = 10
	longLen   = 180
)

// eventWindow is how many seconds of event deltas are kept.
const eventWindow = 900

// maxSessions bounds ServerStatusNetwork.sessions.
const maxSessions = 200

// Options configures a Monitor.
type Options struct {
	Version, Commit string
	// DataDir is the directory whose disk space is watched.
	DataDir string
	// Now is the clock (tests).
	Now func() time.Time
}

// CertInfo describes one TLS certificate the server serves.
type CertInfo struct {
	// Name says which listener: "HTTPS", "QUIC", "classic".
	Name     string
	NotAfter time.Time
	// SelfSigned: browsers do not trust it without an exception (or a
	// pinned hash).
	SelfSigned bool
	// Rotating: the server renews it itself (the development QUIC
	// certificate, pinned by hash), so its short life is not a problem.
	Rotating bool
}

// Backend are the parts of the backend the sampler reads; any may be nil.
type Backend struct {
	// Config is the configuration in effect.
	Config func() *config.Config
	// Video is the screen sharing relay's counters; Camera the camera
	// ones.
	Video  func() video.Stats
	Camera func() video.Stats
	// Transcoding: shares get a transcoded layer; MaxTranscoders caps
	// them. MaxCameraTranscoders caps the cameras' (when the configuration
	// has -camera-transcode).
	Transcoding          bool
	MaxTranscoders       int
	MaxCameraTranscoders int
	// Queue is the state actor's inbox length and capacity.
	Queue func() (n, capacity int)
	// StoreCheck pings the store (run every 10 s off the sampler).
	StoreCheck func(ctx context.Context) error
}

// Monitor collects the server's status. Create one with New; it samples
// once Run is called.
type Monitor struct {
	opts  Options
	now   func() time.Time
	start time.Time
	book  *logBook
	sys   sysReader

	// Events are bumped by the session layer.
	Events Events

	hmu     sync.Mutex
	backend Backend
	certs   func() []CertInfo

	smu      sync.Mutex
	sessions map[uint32]*sessEntry
	gone     totals // what sessions that left had counted

	runOnce sync.Once
	store   atomic.Pointer[storeResult]

	// Everything below is guarded by mu (the sampler writes, Fill reads).
	mu        sync.Mutex
	samples   int
	prevAt    time.Time
	prevCPU   time.Duration
	prevTotal totals
	cur       sample
	hist      histories
	wins      map[string]*window
	prevEv    map[string]uint64
	problems  map[string]*problem
	probes    []probe
	clockAt   time.Time
	clockBy   time.Duration
}

type sessEntry struct {
	c         *Counters
	transport pb.SessionTransport
	joined    time.Time
	prev      totals
	rate      totals // bytes (frames) per second over the last interval
}

type storeResult struct {
	at      time.Time
	err     error
	latency time.Duration
}

// sample is the latest sampled state.
type sample struct {
	at          time.Time
	sys         sysSample
	cpuPercent  float64 // -1: unknown
	queue, qcap int
	total       totals // cumulative, every session that ever joined
	rate        totals // per second over the last interval
	byTransport map[pb.SessionTransport]int
	sessions    []sessionRate
	video       video.Stats
	camera      video.Stats
}

type sessionRate struct {
	session   uint32
	transport pb.SessionTransport
	joined    time.Time
	rate      totals
	total     totals
}

type histories struct {
	cpu         *ring[float64]
	heap        *ring[uint64]
	goroutines  *ring[uint32]
	in, out     [NumKinds]*ring[uint64]
	dgIn, dgOut *ring[uint64]
	totIn       *ring[uint64]
	totOut      *ring[uint64]
	longHeap    *ring[uint64]
	longGor     *ring[uint32]
}

// New returns a Monitor; call Run to start sampling.
func New(opts Options) *Monitor {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	m := &Monitor{
		opts:     opts,
		now:      opts.Now,
		start:    opts.Now(),
		book:     newLogBook(),
		sessions: map[uint32]*sessEntry{},
		wins:     map[string]*window{},
		prevEv:   map[string]uint64{},
		problems: map[string]*problem{},
	}
	m.sys = newRuntimeReader().read
	m.hist = histories{
		cpu: newRing[float64](HistoryLen), heap: newRing[uint64](HistoryLen), goroutines: newRing[uint32](HistoryLen),
		dgIn: newRing[uint64](HistoryLen), dgOut: newRing[uint64](HistoryLen),
		totIn: newRing[uint64](HistoryLen), totOut: newRing[uint64](HistoryLen),
		longHeap: newRing[uint64](longLen), longGor: newRing[uint32](longLen),
	}
	for k := range NumKinds {
		m.hist.in[k] = newRing[uint64](HistoryLen)
		m.hist.out[k] = newRing[uint64](HistoryLen)
	}
	m.probes = defaultProbes()
	return m
}

// LogHandler wraps next: every record still reaches it, and WARN and ERROR
// records are also kept for the status window.
func (m *Monitor) LogHandler(next slog.Handler) slog.Handler {
	return &logTap{next: next, book: m.book}
}

// SetBackend tells the sampler where the backend's numbers are.
func (m *Monitor) SetBackend(b Backend) {
	m.hmu.Lock()
	m.backend = b
	m.hmu.Unlock()
}

// SetCerts tells the sampler how to read the served certificates.
func (m *Monitor) SetCerts(f func() []CertInfo) {
	m.hmu.Lock()
	m.certs = f
	m.hmu.Unlock()
}

func (m *Monitor) hooks() (Backend, func() []CertInfo) {
	m.hmu.Lock()
	defer m.hmu.Unlock()
	return m.backend, m.certs
}

// Register adds a session's counters (after it was admitted). The returned
// func removes them; what they counted stays in the server totals.
func (m *Monitor) Register(session uint32, c *Counters, transport pb.SessionTransport) func() {
	e := &sessEntry{c: c, transport: transport, joined: m.now()}
	m.smu.Lock()
	m.sessions[session] = e
	m.smu.Unlock()
	return func() {
		m.smu.Lock()
		defer m.smu.Unlock()
		if m.sessions[session] == e {
			delete(m.sessions, session)
			m.gone.add(c.load())
		}
	}
}

// Run samples every Interval until ctx ends. Calling it again (another
// owner) does nothing.
func (m *Monitor) Run(ctx context.Context) {
	m.runOnce.Do(func() { go m.run(ctx) })
}

func (m *Monitor) run(ctx context.Context) {
	t := time.NewTicker(Interval)
	defer t.Stop()
	m.Sample()
	n := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		m.Sample()
		if n%10 == 0 {
			go m.checkStore(ctx)
		}
		n++
	}
}

// checkStore pings the store with a timeout and records how it went.
func (m *Monitor) checkStore(ctx context.Context) {
	b, _ := m.hooks()
	if b.StoreCheck == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	start := time.Now()
	err := b.StoreCheck(ctx)
	if ctx.Err() != nil && context.Cause(ctx) != context.DeadlineExceeded && err != nil {
		return // shutting down
	}
	m.store.Store(&storeResult{at: m.now(), err: err, latency: time.Since(start)})
}

// Sample takes one sample now and evaluates the probes (the sampler calls
// it every Interval; tests call it directly).
func (m *Monitor) Sample() {
	now := m.now()
	b, certsFn := m.hooks()
	sys := m.sys(m.opts.DataDir)

	var qn, qc int
	if b.Queue != nil {
		qn, qc = b.Queue()
	}
	// The wire uses uint32. An impossible sample cannot drive queue alarms.
	if qc < 0 || qn < 0 || qn > qc || uint64(qc) > 1<<32-1 {
		qn, qc = 0, 0
	}
	var vs, cs video.Stats
	if b.Video != nil {
		vs = b.Video()
	}
	if b.Camera != nil {
		cs = b.Camera()
	}
	var cfg *config.Config
	if b.Config != nil {
		cfg = b.Config()
	}
	var certs []CertInfo
	if certsFn != nil {
		certs = certsFn()
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	first := m.samples == 0
	dt := Interval
	if !first {
		dt = now.Sub(m.prevAt)
		if dt <= 0 {
			dt = Interval
		}
		// The wall clock moved differently from the monotonic one.
		wall := now.Round(0).Sub(m.prevAt.Round(0))
		if jump := wall - dt; jump > 2*time.Second || jump < -2*time.Second {
			m.clockAt, m.clockBy = now, jump
		}
	}
	perSec := func(n uint64) uint64 {
		return uint64(float64(n) * float64(time.Second) / float64(dt))
	}
	scale := func(t totals) totals {
		var o totals
		for k := range NumKinds {
			o.in[k], o.out[k] = perSec(t.in[k]), perSec(t.out[k])
		}
		o.dgIn, o.dgOut = perSec(t.dgIn), perSec(t.dgOut)
		o.framesOut, o.dropped = t.framesOut, t.dropped // per interval
		return o
	}

	// Sessions.
	s := sample{at: now, sys: sys, cpuPercent: -1, queue: qn, qcap: qc, video: vs, camera: cs, byTransport: map[pb.SessionTransport]int{}}
	m.smu.Lock()
	total := m.gone
	for id, e := range m.sessions {
		t := e.c.load()
		total.add(t)
		e.rate = scale(t.sub(e.prev))
		e.prev = t
		s.byTransport[e.transport]++
		s.sessions = append(s.sessions, sessionRate{session: id, transport: e.transport, joined: e.joined, rate: e.rate, total: t})
	}
	m.smu.Unlock()
	s.total = total
	if !first {
		s.rate = scale(total.sub(m.prevTotal))
	}
	m.prevTotal = total
	slices.SortFunc(s.sessions, func(a, b sessionRate) int {
		ra, rb := a.rate.sumIn()+a.rate.sumOut(), b.rate.sumIn()+b.rate.sumOut()
		switch {
		case ra != rb:
			if ra > rb {
				return -1
			}
			return 1
		case a.session < b.session:
			return -1
		case a.session > b.session:
			return 1
		}
		return 0
	})

	// CPU.
	if sys.cpuOK {
		if !first && m.prevCPU > 0 {
			used := sys.cpu - m.prevCPU
			pct := 100 * float64(used) / (float64(dt) * float64(runtime.NumCPU()))
			s.cpuPercent = min(max(pct, 0), 100)
		}
		m.prevCPU = sys.cpu
	}

	// Histories.
	if !first {
		m.hist.cpu.push(max(s.cpuPercent, 0))
		for k := range NumKinds {
			m.hist.in[k].push(s.rate.in[k])
			m.hist.out[k].push(s.rate.out[k])
		}
		m.hist.dgIn.push(s.rate.dgIn)
		m.hist.dgOut.push(s.rate.dgOut)
		m.hist.totIn.push(s.rate.sumIn())
		m.hist.totOut.push(s.rate.sumOut())
	}
	m.hist.heap.push(sys.heap)
	m.hist.goroutines.push(sys.goroutines)
	if m.samples%longEvery == 0 {
		m.hist.longHeap.push(sys.heap)
		m.hist.longGor.push(sys.goroutines)
	}

	// Event windows: per-second deltas of every cumulative counter the
	// probes read.
	_, warns, errs, storeErrs, dbBusy := m.book.snapshot()
	m.event("rate-limited", m.Events.RateLimited.Load())
	m.event("voice-bandwidth", m.Events.VoiceOverBandwidth.Load())
	m.event("auth-failed", m.Events.AuthFailed.Load())
	m.event("banned", m.Events.Banned.Load())
	m.event("slow-consumer", m.Events.SlowConsumer.Load())
	m.event("frames-out", total.framesOut)
	m.event("dropped", total.dropped)
	m.event("log-warn", warns)
	m.event("log-error", errs)
	m.event("store-error", storeErrs)
	m.event("db-busy", dbBusy)
	m.event("share-over-bandwidth", vs.OverBandwidth)
	m.event("share-invalid", vs.Invalid)
	m.event("share-congested", vs.Congested)
	m.event("share-steps-down", vs.StepsDown)
	m.event("share-steps-up", vs.StepsUp)
	m.event("transcode-starts", vs.TranscodeStarts)
	m.event("transcode-invalid", vs.TranscodeInvalid)

	m.cur = s
	m.prevAt = now
	m.samples++

	e := &env{
		now: now, m: m, s: &s, cfg: cfg, backend: b, certs: certs,
		store: m.store.Load(), clockAt: m.clockAt, clockBy: m.clockBy,
	}
	m.evaluate(e)
}

// event pushes the delta of a cumulative counter into its window.
func (m *Monitor) event(name string, v uint64) {
	w := m.wins[name]
	if w == nil {
		// Counters start at 0 with the process: what happened before
		// the first sample lands in it.
		w = newWindow(eventWindow)
		m.wins[name] = w
	}
	prev := m.prevEv[name]
	d := uint64(0)
	if v > prev {
		d = v - prev
	}
	m.prevEv[name] = v
	w.r.push(d)
}

// events is the sum of a counter's deltas over the last span.
func (m *Monitor) events(name string, span time.Duration) uint64 {
	w := m.wins[name]
	if w == nil {
		return 0
	}
	return w.sum(int(span / Interval))
}
