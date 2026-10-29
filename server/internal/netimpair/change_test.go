package netimpair

import (
	"encoding/binary"
	"net"
	"sync"
	"testing"
	"time"
)

// TestShaperSetKeepsQueue: on a synthetic clock, a rate change mid-burst
// keeps what is queued (the packets admitted before it keep their
// departures) and serialises everything after it at the new rate, behind
// them; setting the rate to 0 makes the link unlimited, and back.
func TestShaperSetKeepsQueue(t *testing.T) {
	s := newShaper(1_000_000, 100*time.Millisecond) // 1250 B: 10 ms
	t0 := time.Unix(1000, 0)
	var last time.Time
	for i := range 5 { // 50 ms queued at once
		d, ok := s.admit(t0, 1250)
		if !ok || d != t0.Add(time.Duration(i+1)*10*time.Millisecond) {
			t.Fatalf("packet %d: depart %s ok=%v", i, d.Sub(t0), ok)
		}
		last = d
	}
	s.set(250_000, 100*time.Millisecond) // 1250 B: 40 ms
	d, ok := s.admit(t0, 1250)
	if !ok || d != last.Add(40*time.Millisecond) {
		t.Fatalf("after the change: depart %s ok=%v, want %s (behind the queue, at the new rate)", d.Sub(t0), ok, last.Add(40*time.Millisecond).Sub(t0))
	}
	// 90 ms queued now; one more 40 ms packet fits (queue 90 < 100), the
	// next does not (130 > 100).
	if _, ok := s.admit(t0, 1250); !ok {
		t.Fatal("refused with 90 ms queued under a 100 ms bound")
	}
	if _, ok := s.admit(t0, 1250); ok {
		t.Fatal("admitted with 130 ms queued under a 100 ms bound")
	}
	// A larger bound takes it at once.
	s.set(250_000, 200*time.Millisecond)
	if _, ok := s.admit(t0, 1250); !ok {
		t.Fatal("refused with 130 ms queued under a 200 ms bound")
	}
	if st := s.stats(); st.RateBitsPerSec != 250_000 || st.TailDropped != 1 {
		t.Fatalf("stats %+v, want the new rate and one drop", st)
	}
	// Unlimited: straight through, uncounted.
	s.set(0, 0)
	if d, ok := s.admit(t0, 1250); !ok || d != t0 {
		t.Fatalf("unlimited: depart %s ok=%v", d.Sub(t0), ok)
	}
	if d, w := s.reserve(t0, 1250); w != 0 || d != t0 {
		t.Fatalf("unlimited reserve: depart %s wait %s", d.Sub(t0), w)
	}
	// Limited again, long after: an idle link.
	s.set(1_000_000, 0)
	late := t0.Add(time.Minute)
	if d, ok := s.admit(late, 1250); !ok || d != late.Add(10*time.Millisecond) {
		t.Fatalf("limited again: depart %s ok=%v", d.Sub(late), ok)
	}
}

// step is one leg of a rate schedule: the link's rate from at (since the
// start) on, and what should get through (0: the rate itself).
type step struct {
	at     time.Duration
	rate   int64
	expect float64
}

// throughputs reports the received bit rate in each step, skipping the
// first settle after the change (the old queue draining, latency).
func throughputs(arr []arrival, start time.Time, steps []step, end time.Duration, settle time.Duration) []float64 {
	out := make([]float64, len(steps))
	for i, s := range steps {
		from := start.Add(s.at + settle)
		to := start.Add(end)
		if i+1 < len(steps) {
			to = start.Add(steps[i+1].at)
		}
		bytes := 0
		for _, a := range arr {
			if !a.at.Before(from) && a.at.Before(to) {
				bytes += a.size
			}
		}
		out[i] = float64(bytes*8) / to.Sub(from).Seconds()
	}
	return out
}

// runSchedule applies each step's rate at its time through set.
func runSchedule(start time.Time, steps []step, set func(int64)) *sync.WaitGroup {
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for _, s := range steps[1:] {
			time.Sleep(time.Until(start.Add(s.at)))
			set(s.rate)
		}
	}()
	return &wg
}

func checkSteps(t *testing.T, dir string, got []float64, steps []step) {
	t.Helper()
	for i, s := range steps {
		want := s.expect
		if want == 0 {
			want = float64(s.rate)
		}
		t.Logf("%s step %d (%s): %.0f bit/s through, want %.0f", dir, i, RateString(s.rate), got[i], want)
		if got[i] < 0.85*want || got[i] > 1.1*want {
			t.Errorf("%s step %d (%s): %.0f bit/s through, want about %.0f", dir, i, RateString(s.rate), got[i], want)
		}
	}
}

// TestRateChangeUp: a client sending a steady 4 Mbit/s through a proxy
// whose up rate goes 2M -> 600k -> unlimited while it runs gets each rate
// through within a quarter second of the change.
func TestRateChangeUp(t *testing.T) {
	sink := startSink(t)
	const offered = 4_000_000
	steps := []step{{0, 2_000_000, 0}, {time.Second, 600_000, 0}, {2 * time.Second, 0, offered}}
	p := Start(t, sink.conn.LocalAddr().String(), Config{UpRate: steps[0].rate, QueueDelay: 100 * time.Millisecond, Latency: 20 * time.Millisecond})
	c, err := net.Dial("udp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	start := time.Now()
	wg := runSchedule(start, steps, func(r int64) { p.Update(func(c *Config) { c.UpRate = r }) })
	blast(c.(*net.UDPConn), nil, offered, 3*time.Second)
	wg.Wait()
	time.Sleep(200 * time.Millisecond)
	checkSteps(t, "up", throughputs(sink.arrivals(), start, steps, 3*time.Second, 250*time.Millisecond), steps)
	if st := p.Stats(); st.Up.RateBitsPerSec != 0 || st.Up.TailDropped == 0 {
		t.Errorf("up stats %+v: want the last (unlimited) rate and the drops of the limited steps", st.Up)
	}
	if got := p.Config().UpRate; got != 0 {
		t.Errorf("Config().UpRate = %d after the schedule, want 0", got)
	}
}

// TestRateChangeDown: the server-to-client direction, 2M -> 600k -> 3M
// under a steady 4 Mbit/s, while the other knobs change too (SetConfig
// replaces the whole config) and Describe/Stats are read concurrently (go
// test -race).
func TestRateChangeDown(t *testing.T) {
	sink := startSink(t)
	const offered = 4_000_000
	steps := []step{{0, 2_000_000, 0}, {time.Second, 600_000, 0}, {2 * time.Second, 3_000_000, 0}}
	base := Config{DownRate: steps[0].rate, QueueDelay: 100 * time.Millisecond, Latency: 20 * time.Millisecond}
	p := Start(t, sink.conn.LocalAddr().String(), base)
	c, err := net.Dial("udp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	req := make([]byte, 21)
	copy(req, "blast")
	binary.BigEndian.PutUint64(req[5:], offered)
	binary.BigEndian.PutUint64(req[13:], uint64(3*time.Second))
	if _, err := c.Write(req); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	wg := runSchedule(start, steps, func(r int64) {
		cfg := base
		cfg.DownRate = r
		cfg.Latency = 10 * time.Millisecond
		p.SetConfig(cfg)
	})
	stop := make(chan struct{})
	var readers sync.WaitGroup
	readers.Add(1)
	go func() { // concurrent readers, for the race detector
		defer readers.Done()
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				_ = p.Describe()
				_ = p.Stats()
				_ = p.RTT()
			}
		}
	}()
	var arr []arrival
	buf := make([]byte, 2048)
	_ = c.SetReadDeadline(start.Add(3500 * time.Millisecond))
	for {
		n, err := c.Read(buf)
		if err != nil {
			break
		}
		arr = append(arr, arrival{at: time.Now(), size: n})
	}
	close(stop)
	readers.Wait()
	wg.Wait()
	checkSteps(t, "down", throughputs(arr, start, steps, 3*time.Second, 250*time.Millisecond), steps)
	if st := p.Stats(); st.Down.RateBitsPerSec != 3_000_000 {
		t.Errorf("down stats %+v: want the last rate", st.Down)
	}
	if p.RTT() != 20*time.Millisecond {
		t.Errorf("RTT %s after SetConfig with 10 ms latency", p.RTT())
	}
}
