package monitor

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
)

// fixture is a Monitor on a fake clock with a scripted sysReader.
type fixture struct {
	t   *testing.T
	m   *Monitor
	now time.Time
	sys sysSample
	vs  video.Stats
	cfg *config.Config
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, now: time.Date(2026, 10, 28, 12, 0, 0, 0, time.UTC)}
	cfg := config.Default()
	f.cfg = &cfg
	f.m = New(Options{Version: "v1.2.3", Commit: "abc1234", Now: func() time.Time { return f.now }})
	f.m.sys = func(string) sysSample { return f.sys }
	f.m.SetBackend(Backend{
		Config: func() *config.Config { return f.cfg },
		Video:  func() video.Stats { return f.vs },
	})
	return f
}

// tick advances the clock one interval and samples.
func (f *fixture) tick() {
	f.now = f.now.Add(Interval)
	f.m.Sample()
}

func (f *fixture) ticks(n int) {
	for range n {
		f.tick()
	}
}

func (f *fixture) status() *pb.ServerStatus {
	st := &pb.ServerStatus{}
	f.m.Fill(st)
	return st
}

func (f *fixture) problem(id string) *pb.ServerProblem {
	for _, p := range f.status().Problems {
		if p.Id == id {
			return p
		}
	}
	return nil
}

func (f *fixture) wantActive(id string, sev pb.ServerProblemSeverity) *pb.ServerProblem {
	f.t.Helper()
	p := f.problem(id)
	if p == nil || !p.Active || p.Severity != sev {
		f.t.Fatalf("%s: got %v, want active %v", id, p, sev)
	}
	return p
}

func (f *fixture) wantQuiet(id string) {
	f.t.Helper()
	if p := f.problem(id); p != nil && p.Active {
		f.t.Fatalf("%s: active %v, want none", id, p)
	}
}

func TestTrafficRatesAndTotals(t *testing.T) {
	f := newFixture(t)
	a, b := &Counters{}, &Counters{}
	f.m.Register(1, a, pb.SessionTransport_SESSION_TRANSPORT_QUIC)
	unregB := f.m.Register(2, b, pb.SessionTransport_SESSION_TRANSPORT_RELAY)
	f.tick() // baseline

	a.DatagramIn(KindVoice, 1000)
	a.DatagramOut(KindVoice, 3000)
	a.Out(KindShareVideo, 50000)
	b.In(KindControl, 200)
	b.FrameOut(KindShareAudio, 400)
	b.Dropped()
	f.tick()

	st := f.status()
	if st.Version != "v1.2.3" || st.Commit != "abc1234" || st.UptimeSecs != 2 {
		t.Fatalf("header %v %v %v", st.Version, st.Commit, st.UptimeSecs)
	}
	n := st.Network
	if n.Total.InRate != 1200 || n.Total.OutRate != 53400 {
		t.Fatalf("total rates %d/%d", n.Total.InRate, n.Total.OutRate)
	}
	kinds := map[string]*pb.ServerTraffic{}
	for _, k := range n.Kinds {
		kinds[k.Name] = k
	}
	if kinds["voice"].InRate != 1000 || kinds["voice"].OutRate != 3000 || kinds["share-video"].OutRate != 50000 ||
		kinds["control"].InRate != 200 || kinds["share-audio"].OutRate != 400 || len(kinds) != int(NumKinds) {
		t.Fatalf("kinds %v", n.Kinds)
	}
	if n.Carriers[0].Name != "datagrams" || n.Carriers[0].InRate != 1000 || n.Carriers[0].OutRate != 3000 ||
		n.Carriers[1].InRate != 200 || n.Carriers[1].OutRate != 50400 {
		t.Fatalf("carriers %v", n.Carriers)
	}
	if len(n.Sessions) != 2 || n.Sessions[0].Session != 1 || n.Sessions[0].VoiceInRate != 1000 || n.Sessions[0].ShareOutRate != 50000 {
		t.Fatalf("sessions (busiest first) %v", n.Sessions)
	}
	if n.Sessions[1].Dropped != 1 || n.Sessions[1].ShareOutRate != 400 || n.Sessions[1].Transport != pb.SessionTransport_SESSION_TRANSPORT_RELAY {
		t.Fatalf("session 2 %v", n.Sessions[1])
	}
	if st.Overview.SessionsQuic != 1 || st.Overview.SessionsRelay != 1 {
		t.Fatalf("overview %v", st.Overview)
	}

	// A quiet second: rates drop to zero, totals stay; a session leaving
	// keeps its bytes in the totals.
	unregB()
	f.tick()
	n = f.status().Network
	if n.Total.InRate != 0 || n.Total.OutRate != 0 || n.Total.InTotal != 1200 || n.Total.OutTotal != 53400 || len(n.Sessions) != 1 {
		t.Fatalf("after: %v sessions %d", n.Total, len(n.Sessions))
	}
	if got := n.Total.OutHistory; len(got) != 2 || got[0] != 53400 || got[1] != 0 {
		t.Fatalf("history %v", got)
	}
}

func TestHistoriesKeepAMinute(t *testing.T) {
	f := newFixture(t)
	f.ticks(HistoryLen + 25)
	st := f.status()
	if len(st.Network.Total.InHistory) != HistoryLen || len(st.Load.CpuHistory) != HistoryLen || len(st.Load.HeapHistory) != HistoryLen {
		t.Fatalf("history lengths %d %d %d", len(st.Network.Total.InHistory), len(st.Load.CpuHistory), len(st.Load.HeapHistory))
	}
}

func TestLoadNumbers(t *testing.T) {
	f := newFixture(t)
	f.sys = sysSample{cpuOK: true, cpu: time.Second, heap: 10 << 20, rss: 50 << 20, memTotal: 1 << 30, goroutines: 42,
		load: [3]float64{0.5, 0.4, 0.3}, loadOK: true, diskOK: true, diskFree: 5 << 30, diskTotal: 10 << 30, gcPauseMax: 300 * time.Microsecond}
	f.tick()
	f.sys.cpu += time.Duration(runtime.NumCPU()) * 500 * time.Millisecond // half of every core
	f.tick()
	l := f.status().Load
	if l.CpuPercent < 49 || l.CpuPercent > 51 {
		t.Fatalf("cpu %v", l.CpuPercent)
	}
	if l.HeapBytes != 10<<20 || l.RssBytes != 50<<20 || l.Goroutines != 42 || l.Load1 != 0.5 || l.DiskFreeBytes != 5<<30 || l.GcPauseMaxUs != 300 {
		t.Fatalf("load %v", l)
	}
	// Unknown on this platform: -1 / 0.
	f.sys = sysSample{}
	f.tick()
	l = f.status().Load
	if l.CpuPercent != -1 || l.Load1 != -1 || l.RssBytes != 0 || l.DiskTotalBytes != 0 {
		t.Fatalf("unknown %v", l)
	}
}

func TestLogTap(t *testing.T) {
	f := newFixture(t)
	var buf bytes.Buffer
	log := slog.New(f.m.LogHandler(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelError})))
	log.Info("hello")
	log.With("session", 7).WithGroup("db").Warn("slow write", "took", "2 s")
	log.Error("state: store settings", "err", errors.New("sqlite: disk I/O error"))
	log.Error("store: GetMeta", "err", errors.New("database is locked (5) (SQLITE_BUSY)"))

	// The next handler still filters by its own level.
	if out := buf.String(); strings.Contains(out, "hello") || strings.Contains(out, "slow write") || !strings.Contains(out, "store settings") {
		t.Fatalf("passed through: %q", out)
	}
	f.tick()
	st := f.status()
	if st.LogWarnings != 1 || st.LogErrors != 2 || len(st.Log) != 3 {
		t.Fatalf("counts %d %d lines %d", st.LogWarnings, st.LogErrors, len(st.Log))
	}
	if l := st.Log[0]; l.Level != "WARN" || l.Message != "slow write" || l.Attrs != `session=7 db.took="2 s"` {
		t.Fatalf("line %+v", l)
	}
	f.wantActive("log-errors", sevErr)
	f.wantActive("log-warnings", sevWarn)
	f.wantActive("store-errors", sevErr)
	f.wantActive("db-busy", sevWarn)
	if p := f.problem("log-errors"); p.Count != 2 || !strings.Contains(p.Detail, "2 errors") {
		t.Fatalf("log-errors %v", p)
	}

	// The tap keeps the last MaxLogLines.
	for range MaxLogLines + 10 {
		log.Warn("again")
	}
	if n := len(f.status().Log); n != MaxLogLines {
		t.Fatalf("kept %d", n)
	}
}

func TestCPUProbeFiresAndClears(t *testing.T) {
	f := newFixture(t)
	f.sys.cpuOK = true
	f.sys.cpu = time.Second
	busy := func(frac float64, n int) {
		for range n {
			f.sys.cpu += time.Duration(frac * float64(runtime.NumCPU()) * float64(Interval))
			f.tick()
		}
	}
	busy(0.5, 15)
	f.wantQuiet("cpu")
	busy(0.9, 11)
	f.wantActive("cpu", sevWarn)
	busy(0.99, 11)
	p := f.wantActive("cpu", sevErr)
	if p.Count != 1 || p.FirstSeenMs == 0 || !strings.Contains(p.Advice, "transcod") {
		t.Fatalf("cpu %v", p)
	}
	// Back to idle: still active for the hold, then resolved (kept).
	busy(0.1, 10)
	if p := f.problem("cpu"); p == nil || !p.Active {
		t.Fatalf("held: %v", p)
	}
	busy(0.1, 11)
	if p := f.problem("cpu"); p == nil || p.Active || p.Count != 1 {
		t.Fatalf("resolved: %v", p)
	}
	// A second spike counts again.
	busy(0.99, 12)
	if p := f.wantActive("cpu", sevErr); p.Count != 2 {
		t.Fatalf("count %d", p.Count)
	}
	// Resolved problems are dropped after keepResolved.
	busy(0, 25)
	f.now = f.now.Add(keepResolved)
	f.tick()
	if p := f.problem("cpu"); p != nil {
		t.Fatalf("kept %v", p)
	}
}

func TestMemoryAndDiskProbes(t *testing.T) {
	f := newFixture(t)
	f.sys = sysSample{rss: 700 << 20, memTotal: 1 << 30, diskOK: true, diskFree: 50 << 30, diskTotal: 100 << 30}
	f.tick()
	f.wantQuiet("memory")
	f.wantQuiet("disk")
	f.sys.rss = 900 << 20
	f.tick()
	f.wantActive("memory", sevWarn)
	f.sys.rss = 1000 << 20
	f.tick()
	f.wantActive("memory", sevErr)

	f.sys.diskFree = 8 << 30 // 8%
	f.tick()
	f.wantActive("disk", sevWarn)
	f.sys.diskFree = 2 << 30 // 2%
	f.tick()
	if p := f.wantActive("disk", sevErr); !strings.Contains(p.Detail, "2.0 GiB free") {
		t.Fatalf("detail %q", p.Detail)
	}
}

func TestLeakProbes(t *testing.T) {
	f := newFixture(t)
	// Flat for 10 minutes: nothing.
	f.sys.heap, f.sys.goroutines = 100<<20, 300
	f.ticks(600)
	f.wantQuiet("memory-growth")
	f.wantQuiet("goroutine-leak")
	// Then steady growth (with GC sawtooth) for 10 minutes.
	for i := range 600 {
		saw := uint64(i%30) << 20
		f.sys.heap = 100<<20 + uint64(i)<<18 + saw // +150 MiB over 10 min
		f.sys.goroutines = uint32(300 + i)         //nolint:gosec
		f.tick()
	}
	f.wantActive("memory-growth", sevWarn)
	f.wantActive("goroutine-leak", sevWarn)

	from, to, rising := floorRise([]float64{5, 4, 3}, 1)
	if rising || from != 0 || to != 0 {
		t.Fatal("too short")
	}
	vals := make([]float64, 60)
	for i := range vals {
		vals[i] = 1000 - float64(i)
	}
	if _, _, rising := floorRise(vals, 1); rising {
		t.Fatal("falling")
	}
}

func TestEventProbes(t *testing.T) {
	f := newFixture(t)
	f.tick()
	f.m.Events.RateLimited.Add(19)
	f.tick()
	f.wantQuiet("rate-limited")
	f.m.Events.RateLimited.Add(1)
	f.tick()
	p := f.wantActive("rate-limited", sevWarn)
	if p.Count != 20 {
		t.Fatalf("count %d", p.Count)
	}
	f.m.Events.RateLimited.Add(5)
	f.tick()
	if p := f.problem("rate-limited"); p.Count != 25 {
		t.Fatalf("count %d", p.Count)
	}
	// A minute later the window is empty; after the hold it resolves.
	f.ticks(70)
	f.wantQuiet("rate-limited")

	f.m.Events.AuthFailed.Add(10)
	f.m.Events.Banned.Add(5)
	f.m.Events.SlowConsumer.Add(1)
	f.tick()
	f.wantActive("auth-failures", sevWarn)
	f.wantActive("banned", sevInfo)
	f.wantActive("slow-consumer", sevWarn)
}

func TestVoiceDropProbe(t *testing.T) {
	f := newFixture(t)
	c := &Counters{}
	f.m.Register(1, c, pb.SessionTransport_SESSION_TRANSPORT_QUIC)
	f.tick()
	for range 1000 {
		c.DatagramOut(KindVoice, 100)
	}
	for range 10 {
		c.Dropped()
	}
	f.tick()
	f.wantQuiet("voice-drops") // 10 dropped: under 50
	for range 200 {
		c.Dropped()
	}
	f.tick()
	f.wantActive("voice-drops", sevErr) // 210 of 1210: 17%
}

func TestRelayFallbackProbe(t *testing.T) {
	f := newFixture(t)
	f.m.Register(1, &Counters{}, pb.SessionTransport_SESSION_TRANSPORT_QUIC)
	f.m.Register(2, &Counters{}, pb.SessionTransport_SESSION_TRANSPORT_RELAY)
	f.tick()
	f.wantActive("relay-fallback", sevInfo)
	f.m.Register(3, &Counters{}, pb.SessionTransport_SESSION_TRANSPORT_RELAY)
	f.m.Register(4, &Counters{}, pb.SessionTransport_SESSION_TRANSPORT_RELAY)
	f.tick()
	if p := f.wantActive("relay-fallback", sevWarn); !strings.Contains(p.Title, "UDP blocked") {
		t.Fatalf("title %q", p.Title)
	}
}

func TestCertProbes(t *testing.T) {
	f := newFixture(t)
	var certs []CertInfo
	f.m.SetCerts(func() []CertInfo { return certs })
	certs = []CertInfo{{Name: "HTTPS", NotAfter: f.now.Add(60 * 24 * time.Hour)}, {Name: "QUIC", NotAfter: f.now.Add(time.Hour), SelfSigned: true, Rotating: true}}
	f.tick()
	f.wantQuiet("cert-expiry") // the rotating one is not a problem
	f.wantQuiet("cert-self-signed")
	certs[0].NotAfter = f.now.Add(10 * 24 * time.Hour)
	f.tick()
	f.wantActive("cert-expiry", sevWarn)
	certs[0].NotAfter = f.now.Add(24 * time.Hour)
	f.tick()
	f.wantActive("cert-expiry", sevErr)
	certs[0].NotAfter = f.now.Add(-time.Hour)
	f.tick()
	if p := f.wantActive("cert-expiry", sevErr); p.Title != "TLS certificate expired" {
		t.Fatalf("title %q", p.Title)
	}
	certs[0] = CertInfo{Name: "HTTPS", NotAfter: f.now.Add(365 * 24 * time.Hour), SelfSigned: true}
	f.ticks(3)
	f.wantQuiet("cert-expiry")
	f.wantActive("cert-self-signed", sevInfo)
}

func TestShareAndTranscoderProbes(t *testing.T) {
	f := newFixture(t)
	f.m.SetBackend(Backend{
		Config:         func() *config.Config { return f.cfg },
		Video:          func() video.Stats { return f.vs },
		Transcoding:    true,
		MaxTranscoders: 2,
	})
	f.tick()
	f.vs.OverBandwidth += 3
	f.vs.Congested += 5
	f.vs.StepsDown += 12
	f.vs.StepsUp += 1
	f.vs.TranscodeInvalid += 5
	f.vs.Transcoders = 2
	f.tick()
	for _, id := range []string{"share-over-bandwidth", "share-congested", "share-stepping-down", "transcoder-failures", "transcoder-cap"} {
		f.wantActive(id, sevWarn)
	}
	f.wantQuiet("transcoding-off")
	if st := f.status(); st.Overview.Transcoders != 2 || st.Overview.MaxTranscoders != 2 || st.Relay.OverBandwidth != 3 {
		t.Fatalf("overview %v relay %v", st.Overview, st.Relay)
	}

	// -video-transcode auto without ffmpeg.
	f.m.SetBackend(Backend{Config: func() *config.Config { return f.cfg }, Video: func() video.Stats { return f.vs }})
	f.tick()
	f.wantActive("transcoding-off", sevInfo)
}

func TestUplinkProbe(t *testing.T) {
	f := newFixture(t)
	c := &Counters{}
	f.m.Register(1, c, pb.SessionTransport_SESSION_TRANSPORT_QUIC)
	f.tick()
	send := func(bytesPerSec int, n int) {
		for range n {
			c.Out(KindShareVideo, bytesPerSec)
			f.tick()
		}
	}
	send(1_000_000, 10) // 8 Mbit/s, no uplink configured
	f.wantQuiet("uplink")
	next := *f.cfg
	next.UplinkBandwidth = 10_000_000
	f.cfg = &next
	send(1_000_000, 10) // 80%
	f.wantActive("uplink", sevWarn)
	send(1_200_000, 10)
	f.wantActive("uplink", sevErr)
	if f.status().Network.UplinkBits != 10_000_000 {
		t.Fatal("uplink_bits")
	}
}

func TestMalformedQueueSamplesAreUnavailable(t *testing.T) {
	cases := [][2]int{{-1, 10}, {1, -1}, {1, 0}, {11, 10}}
	tooLarge := int64(1) << 32
	if int64(int(tooLarge)) == tooLarge {
		cases = append(cases, [2]int{0, int(tooLarge)})
	}
	for _, tc := range cases {
		f := newFixture(t)
		f.m.SetBackend(Backend{Queue: func() (int, int) { return tc[0], tc[1] }})
		f.tick()
		load := f.status().Load
		if load.ActorQueue != 0 || load.ActorQueueCap != 0 {
			t.Errorf("sample %v reported %d / %d", tc, load.ActorQueue, load.ActorQueueCap)
		}
		f.wantQuiet("actor-queue")
	}
}

func TestQueueStoreAndClockProbes(t *testing.T) {
	f := newFixture(t)
	q := 0
	f.m.SetBackend(Backend{
		Queue:      func() (int, int) { return q, 100 },
		StoreCheck: func(context.Context) error { return errors.New("disk I/O error") },
	})
	q = 60
	f.tick()
	f.wantActive("actor-queue", sevWarn)
	q = 95
	f.tick()
	f.wantActive("actor-queue", sevErr)

	f.m.checkStore(context.Background())
	f.tick()
	if p := f.wantActive("store", sevErr); !strings.Contains(p.Detail, "disk I/O error") {
		t.Fatalf("detail %q", p.Detail)
	}

	// The clock probe reads the jump the sampler saw (a fake clock has no
	// monotonic reading, so set it as Sample would).
	f.m.mu.Lock()
	f.m.clockAt, f.m.clockBy = f.now, -5*time.Second
	f.m.mu.Unlock()
	f.tick()
	if p := f.wantActive("clock", sevWarn); !strings.Contains(p.Detail, "back by 5s") {
		t.Fatalf("detail %q", p.Detail)
	}
}

func TestProblemOrder(t *testing.T) {
	f := newFixture(t)
	f.m.Register(1, &Counters{}, pb.SessionTransport_SESSION_TRANSPORT_RELAY) // info
	f.sys = sysSample{diskOK: true, diskFree: 1 << 20, diskTotal: 100 << 30}  // error
	q := 60
	f.m.SetBackend(Backend{Queue: func() (int, int) { return q, 100 }}) // warning
	f.tick()
	var ids []string
	for _, p := range f.status().Problems {
		ids = append(ids, p.Id)
	}
	if strings.Join(ids, ",") != "disk,actor-queue,relay-fallback" {
		t.Fatalf("order %v", ids)
	}
}

func TestRunSamples(t *testing.T) {
	m := New(Options{DataDir: t.TempDir()})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m.Run(ctx)
	m.Run(ctx) // idempotent
	deadline := time.Now().Add(5 * time.Second)
	for {
		st := &pb.ServerStatus{}
		m.Fill(st)
		if st.Load.Goroutines > 0 && st.Load.HeapBytes > 0 && st.Load.Cores > 0 {
			if runtime.GOOS == "linux" && (st.Load.RssBytes == 0 || st.Load.Load1 < 0 || st.Load.DiskTotalBytes == 0) {
				t.Fatalf("linux load %v", st.Load)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("no sample: %v", st.Load)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestNilCounters(t *testing.T) {
	var c *Counters
	c.In(KindVoice, 1)
	c.Out(KindVoice, 1)
	c.DatagramIn(KindVoice, 1)
	c.DatagramOut(KindVoice, 1)
	c.FrameOut(KindVoice, 1)
	c.Dropped()
	if KindBlob.String() != "blobs" || Kind(99).String() != "unknown" {
		t.Fatal("names")
	}
}
