package netimpair

import (
	"encoding/binary"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

// TestShaperSerialises: the bottleneck on its own, on a synthetic clock.
// Packets offered at twice the link rate leave exactly one serialisation
// time apart, the queue grows to the bound and no further, and from then on
// about half the packets are tail-dropped.
func TestShaperSerialises(t *testing.T) {
	const rate = 1_000_000 // bit/s: a 1250-byte packet takes 10 ms
	s := newShaper(rate, 100*time.Millisecond)
	t0 := time.Unix(1000, 0)
	var departs []time.Time
	dropped := 0
	for i := range 200 { // one packet every 5 ms: 2 Mbit/s offered
		now := t0.Add(time.Duration(i) * 5 * time.Millisecond)
		d, ok := s.admit(now, 1250)
		if !ok {
			dropped++
			continue
		}
		if q := d.Sub(now) - 10*time.Millisecond; q > 100*time.Millisecond {
			t.Fatalf("packet %d queued %s, past the 100 ms bound", i, q)
		}
		departs = append(departs, d)
	}
	for i := 1; i < len(departs); i++ {
		if gap := departs[i].Sub(departs[i-1]); gap < 10*time.Millisecond {
			t.Fatalf("departures %d and %d only %s apart; the link was shared, not serialised", i-1, i, gap)
		}
	}
	// 1 s offered at 2x: about 1 s worth of link time passes (plus the 100 ms
	// queue at the end), so about 100-110 packets pass and the rest drop.
	st := s.stats()
	if st.Passed < 100 || st.Passed > 112 || int(st.TailDropped) != dropped || dropped < 85 {
		t.Fatalf("passed %d, dropped %d (%d counted); want ~105 passed and the rest dropped", st.Passed, dropped, st.TailDropped)
	}
	if st.MaxQueueDelay > 100*time.Millisecond || st.MaxQueueDelay < 90*time.Millisecond {
		t.Fatalf("max queue delay %s, want just under the 100 ms bound", st.MaxQueueDelay)
	}
	// An idle link drains: a packet long after the burst goes straight out.
	late := t0.Add(10 * time.Second)
	if d, ok := s.admit(late, 1250); !ok || d.Sub(late) != 10*time.Millisecond {
		t.Fatalf("idle link: departure after %s (ok=%v), want 10 ms", d.Sub(late), ok)
	}
}

// TestShaperReserveWaits: the TCP side is never dropped; a full queue says
// how long to wait instead.
func TestShaperReserveWaits(t *testing.T) {
	s := newShaper(1_000_000, 50*time.Millisecond)
	t0 := time.Unix(1000, 0)
	for i := range 6 { // 6 x 10 ms back to back: the queue reaches 50 ms
		if _, wait := s.reserve(t0, 1250); wait != 0 {
			t.Fatalf("segment %d had to wait %s with room in the queue", i, wait)
		}
	}
	if _, wait := s.reserve(t0, 1250); wait != 10*time.Millisecond {
		t.Fatalf("full queue: wait %s, want 10 ms", wait)
	}
	if st := s.stats(); st.TailDropped != 0 {
		t.Fatalf("reserve dropped %d", st.TailDropped)
	}
}

func TestParseRate(t *testing.T) {
	for in, want := range map[string]int64{"0": 0, "": 0, "6M": 6_000_000, "800k": 800_000, "1.5M": 1_500_000, "400000": 400_000, "2Mbit/s": 2_000_000} {
		got, err := ParseRate(in)
		if err != nil || got != want {
			t.Errorf("ParseRate(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, bad := range []string{"fast", "-1M", "M"} {
		if _, err := ParseRate(bad); err == nil {
			t.Errorf("ParseRate(%q) accepted", bad)
		}
	}
}

// udpSink is a UDP server that records every packet it gets (arrival time,
// and the send time the client stamped in its first 8 bytes), and on a
// packet starting with "blast" sends packets back at the rate it names.
type udpSink struct {
	conn *net.UDPConn
	mu   sync.Mutex
	recv []arrival
}

type arrival struct {
	at, sent time.Time
	size     int
}

func startSink(t *testing.T) *udpSink {
	t.Helper()
	c, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	s := &udpSink{conn: c}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := c.ReadFromUDP(buf)
			if err != nil {
				return
			}
			now := time.Now()
			if n >= 5 && string(buf[:5]) == "blast" {
				bps := int64(binary.BigEndian.Uint64(buf[5:13]))
				dur := time.Duration(binary.BigEndian.Uint64(buf[13:21]))
				go blast(c, from, bps, dur)
				continue
			}
			if n >= 8 {
				s.mu.Lock()
				s.recv = append(s.recv, arrival{at: now, sent: time.Unix(0, int64(binary.BigEndian.Uint64(buf))), size: n})
				s.mu.Unlock()
			}
		}
	}()
	return s
}

func (s *udpSink) arrivals() []arrival {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]arrival(nil), s.recv...)
}

// blast sends 1200-byte packets stamped with their send time at bps for dur,
// paced in 2 ms steps (a steady sender, not one burst).
func blast(c *net.UDPConn, to *net.UDPAddr, bps int64, dur time.Duration) {
	const size = 1200
	pkt := make([]byte, size)
	start := time.Now()
	sent := int64(0)
	for time.Since(start) < dur {
		due := int64(time.Since(start).Seconds() * float64(bps) / 8)
		for sent+size <= due {
			binary.BigEndian.PutUint64(pkt, uint64(time.Now().UnixNano()))
			if to == nil {
				_, _ = c.Write(pkt)
			} else {
				_, _ = c.WriteToUDP(pkt, to)
			}
			sent += size
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// measure reports the throughput over the arrivals after the first `skip`
// of the run (the queue filling) and the longest one-way delay.
func measure(arr []arrival, skip time.Duration) (bps float64, maxDelay time.Duration) {
	if len(arr) < 2 {
		return 0, 0
	}
	from := arr[0].at.Add(skip)
	var bytes int
	var first, last time.Time
	for _, a := range arr {
		if d := a.at.Sub(a.sent); d > maxDelay {
			maxDelay = d
		}
		if a.at.Before(from) {
			continue
		}
		if first.IsZero() {
			first = a.at
		} else {
			bytes += a.size
		}
		last = a.at
	}
	if !last.After(first) {
		return 0, maxDelay
	}
	return float64(bytes*8) / last.Sub(first).Seconds(), maxDelay
}

// TestBottleneckUp: a client sending at twice UpRate through the proxy gets
// the rate through and no more, each packet's delay stays within latency +
// queue bound + one packet, and the excess is tail-dropped.
func TestBottleneckUp(t *testing.T) {
	sink := startSink(t)
	const rate = 2_000_000
	cfg := Config{UpRate: rate, QueueDelay: 100 * time.Millisecond, Latency: 20 * time.Millisecond}
	p := Start(t, sink.conn.LocalAddr().String(), cfg)
	c, err := net.Dial("udp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	blast(c.(*net.UDPConn), nil, 2*rate, 2*time.Second)
	time.Sleep(300 * time.Millisecond) // the queue drains

	got, maxDelay := measure(sink.arrivals(), 300*time.Millisecond)
	st := p.Stats()
	t.Logf("%s: %.0f bit/s through, max one-way delay %s, %+v", p.Describe(), got, maxDelay, st.Up)
	if got < 0.9*rate || got > 1.05*rate {
		t.Errorf("throughput %.0f bit/s, want close to %d", got, rate)
	}
	// 20 ms latency + 100 ms queue + 4.8 ms serialisation, plus scheduling slack.
	if maxDelay > 145*time.Millisecond {
		t.Errorf("max one-way delay %s: the queue is not bounded at 100 ms", maxDelay)
	}
	if maxDelay < 110*time.Millisecond {
		t.Errorf("max one-way delay %s: the queue never filled at twice the rate", maxDelay)
	}
	if st.Up.TailDropped < st.Up.Passed/2 {
		t.Errorf("tail drops %d of %d passed: at twice the rate about half should drop", st.Up.TailDropped, st.Up.Passed)
	}
	if st.Down.Passed != 0 || st.Down.RateBitsPerSec != 0 {
		t.Errorf("the unlimited down direction has shaper stats: %+v", st.Down)
	}
}

// TestBottleneckDown: the server-to-client direction, at 4x the rate, and a
// rate below what the sender wants is what the client receives.
func TestBottleneckDown(t *testing.T) {
	sink := startSink(t)
	const rate = 800_000
	p := Start(t, sink.conn.LocalAddr().String(), Config{DownRate: rate, Latency: 30 * time.Millisecond})
	c, err := net.Dial("udp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	req := make([]byte, 21)
	copy(req, "blast")
	binary.BigEndian.PutUint64(req[5:], 4*rate)
	binary.BigEndian.PutUint64(req[13:], uint64(2*time.Second))
	if _, err := c.Write(req); err != nil {
		t.Fatal(err)
	}
	var arr []arrival
	buf := make([]byte, 2048)
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		n, err := c.Read(buf)
		if err != nil {
			break
		}
		arr = append(arr, arrival{at: time.Now(), sent: time.Unix(0, int64(binary.BigEndian.Uint64(buf))), size: n})
	}
	got, maxDelay := measure(arr, 400*time.Millisecond)
	st := p.Stats()
	t.Logf("%s: %.0f bit/s through, max one-way delay %s, %+v", p.Describe(), got, maxDelay, st.Down)
	if got < 0.9*rate || got > 1.05*rate {
		t.Errorf("throughput %.0f bit/s, want close to %d", got, rate)
	}
	// 30 ms + the default 250 ms queue + 12 ms serialisation, plus slack.
	if maxDelay > 320*time.Millisecond || maxDelay < 260*time.Millisecond {
		t.Errorf("max one-way delay %s, want just under 30 ms + 250 ms + one packet", maxDelay)
	}
	if st.Down.TailDropped == 0 || st.Down.MaxQueueDelay > DefaultQueueDelay {
		t.Errorf("down link: %+v; want tail drops and a queue bounded at %s", st.Down, DefaultQueueDelay)
	}
}

// TestBottleneckTCP: with ShapeTCP a download takes as long as the rate says
// and nothing is lost.
func TestBottleneckTCP(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	const size = 250_000
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write(make([]byte, size))
	}()
	const rate = 2_000_000 // 250 kB in 1 s
	p := Start(t, ln.Addr().String(), Config{DownRate: rate, ShapeTCP: true})
	c, err := net.Dial("tcp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	start := time.Now()
	n, _ := io.CopyN(io.Discard, c, size)
	took := time.Since(start)
	t.Logf("%d bytes in %s, %+v", n, took, p.Stats().Down)
	if n != size {
		t.Fatalf("got %d bytes, want %d", n, size)
	}
	if took < 900*time.Millisecond || took > 1300*time.Millisecond {
		t.Errorf("took %s, want about 1 s at %d bit/s", took, rate)
	}
}
