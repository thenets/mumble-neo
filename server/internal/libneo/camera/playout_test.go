package camera

import (
	"math"
	"sort"
	"testing"
)

// Ported from web/src/video/playout.test.ts.

const frameI = 1000.0 / 30

type pframe struct {
	media  float64
	closed bool
}

type intervals struct{ mean, stddev float64 }

func intervalStats(ts []float64) intervals {
	if len(ts) < 2 {
		return intervals{}
	}
	var d []float64
	for i := 1; i < len(ts); i++ {
		d = append(d, ts[i]-ts[i-1])
	}
	m := 0.0
	for _, x := range d {
		m += x
	}
	m /= float64(len(d))
	v := 0.0
	for _, x := range d {
		v += (x - m) * (x - m)
	}
	return intervals{m, math.Sqrt(v / float64(len(d)))}
}

func lcg(seed uint32) func() float64 {
	s := seed
	return func() float64 {
		s = s*1664525 + 1013904223
		return float64(s) / (1 << 32)
	}
}

type drawn struct{ at, media float64 }

// runPlayout pushes frames with media times k*I arriving at arrival(k),
// drawing on a 60 Hz refresh.
func runPlayout(arrival func(k int) float64, frames int, o PlayoutOptions) (*Playout[*pframe], []*pframe, []drawn, float64) {
	o.IntervalMs = frameI
	closed := 0
	o.OnDrop = func(f any) { f.(*pframe).closed = true; closed++ }
	p := NewPlayout[*pframe](o)
	type ev struct {
		at float64
		k  int
	}
	var evs []ev
	for k := range frames {
		evs = append(evs, ev{arrival(k), k})
	}
	sort.SliceStable(evs, func(i, j int) bool { return evs[i].at < evs[j].at })
	var all []*pframe
	var out []drawn
	end := evs[len(evs)-1].at + 500
	e := 0
	maxDelay := 0.0
	for t := 0.0; t <= end; t += 1000.0 / 60 {
		for e < len(evs) && evs[e].at <= t {
			f := &pframe{media: float64(evs[e].k) * frameI}
			all = append(all, f)
			p.Push(f, f.media, evs[e].at)
			e++
		}
		if f, ok := p.Pick(t); ok {
			out = append(out, drawn{t, f.media})
			f.closed = true
		}
		maxDelay = math.Max(maxDelay, p.DelayMs())
	}
	return p, all, out, maxDelay
}

func ats(d []drawn) []float64 {
	var out []float64
	for _, x := range d {
		out = append(out, x.at)
	}
	return out
}

func TestPlayoutLateOnlyBeyondCap(t *testing.T) {
	p := NewPlayout[*pframe](PlayoutOptions{IntervalMs: frameI})
	var late []bool
	for k := range 60 {
		f := &pframe{media: float64(k) * frameI}
		extra := 0.0
		if k == 30 {
			extra = 150
		}
		at := f.media + 40 + extra + float64(k%2)*10
		late = append(late, p.Push(f, f.media, at))
		p.Pick(at)
		if !(p.DueAt(f.media) > f.media) {
			t.Fatalf("due before media at %d", k)
		}
	}
	n := 0
	for _, l := range late {
		if l {
			n++
		}
	}
	if n != 1 || !late[30] || p.SlackMs() != 8 {
		t.Fatalf("late %d (30: %v), slack %v", n, late[30], p.SlackMs())
	}
}

func TestPlayoutEvensJitter(t *testing.T) {
	r := lcg(1)
	last := 0.0
	p, all, out, _ := runPlayout(func(k int) float64 {
		last = math.Max(last, 40+float64(k)*frameI+r()*30)
		return last
	}, 300, PlayoutOptions{})
	st := intervalStats(ats(out[30:]))
	if math.Abs(st.mean-frameI) > 0.5 || st.stddev >= 6 || len(out) <= 290 || p.LateDrops >= 5 {
		t.Fatalf("mean %v stddev %v drawn %d lateDrops %d", st.mean, st.stddev, len(out), p.LateDrops)
	}
	for _, f := range all {
		if !f.closed {
			t.Fatal("a frame neither drawn nor dropped")
		}
	}
}

func TestPlayoutRelayBunching(t *testing.T) {
	arrival := func(k int) float64 { return 30 + float64(k/3+1)*3*frameI + float64(k%3)*0.2 }
	_, _, out, maxDelay := runPlayout(arrival, 300, PlayoutOptions{})
	var raw []float64
	for k := range 300 {
		raw = append(raw, arrival(k))
	}
	rs, os := intervalStats(raw), intervalStats(ats(out[30:]))
	if rs.stddev <= 30 || os.stddev >= 8 || math.Abs(os.mean-frameI) > 0.5 || maxDelay > 100+1e-6 {
		t.Fatalf("raw %v drawn %v maxDelay %v", rs, os, maxDelay)
	}
}

func TestPlayoutBoundsDelay(t *testing.T) {
	last := 0.0
	p, _, out, maxDelay := runPlayout(func(k int) float64 {
		spike := 0.0
		if k%50 == 25 && k < 300 {
			spike = 300
		}
		last = math.Max(last, 20+float64(k)*frameI+spike)
		return last
	}, 340, PlayoutOptions{})
	if maxDelay > 100+1e-6 || p.LateDrops == 0 {
		t.Fatalf("maxDelay %v lateDrops %d", maxDelay, p.LateDrops)
	}
	if tail := intervalStats(ats(out[len(out)-20:])); tail.stddev >= 6 {
		t.Fatalf("tail %v", tail)
	}
	for _, d := range out {
		if d.at-d.media >= 20+300+100+20 {
			t.Fatalf("latency ran away: %v", d)
		}
	}
}

func TestPlayoutAdaptsSlowly(t *testing.T) {
	p := NewPlayout[*pframe](PlayoutOptions{IntervalMs: frameI})
	push := func(k int, late float64) {
		at := 50 + float64(k)*frameI + late
		p.Push(&pframe{}, float64(k)*frameI, at)
		p.Pick(at + 1000)
	}
	push(0, 0)
	if math.Abs(p.DelayMs()-frameI) > 1e-6 {
		t.Fatalf("first delay %v", p.DelayMs())
	}
	for k := 1; k < 30; k++ {
		l := 0.0
		if k%10 == 5 {
			l = 60
		}
		push(k, l)
	}
	grown := p.DelayMs()
	if grown < 60 || grown > 100 {
		t.Fatalf("grown %v", grown)
	}
	for k := 30; k < 120; k++ {
		push(k, 0)
	}
	later := p.DelayMs()
	if later >= grown || later <= grown-15 {
		t.Fatalf("later %v grown %v", later, grown)
	}
	for k := 60; k < 600; k++ {
		push(k, 0)
	}
	if math.Abs(p.DelayMs()-frameI) > 0.5 {
		t.Fatalf("settled %v", p.DelayMs())
	}
}

func TestPlayoutQueueCapAndReset(t *testing.T) {
	dropped := 0
	p := NewPlayout[*pframe](PlayoutOptions{IntervalMs: frameI, MaxQueue: 4, OnDrop: func(any) { dropped++ }})
	for k := range 10 {
		m := float64(k) * frameI
		p.Push(&pframe{media: m}, m-1000, 0)
	}
	if p.Queued() != 4 || dropped != 6 || p.LateDrops != 6 {
		t.Fatalf("queued %d dropped %d late %d", p.Queued(), dropped, p.LateDrops)
	}
	p.Reset()
	if dropped != 10 || p.Queued() != 0 {
		t.Fatalf("reset: dropped %d queued %d", dropped, p.Queued())
	}
	if _, ok := p.MediaAt(0); ok {
		t.Fatal("MediaAt after reset")
	}
}

func TestPlayoutPicksNewestDue(t *testing.T) {
	p := NewPlayout[*pframe](PlayoutOptions{IntervalMs: frameI})
	a, b, c := &pframe{}, &pframe{}, &pframe{}
	p.Push(a, 0, 10)
	p.Push(b, frameI, 11)
	p.Push(c, 2*frameI, 12)
	if f, ok := p.Pick(1000); !ok || f != c || p.LateDrops != 2 {
		t.Fatalf("pick %v %v late %d", f == c, ok, p.LateDrops)
	}
	if _, ok := p.Pick(1000); ok {
		t.Fatal("picked twice")
	}
	if _, ok := p.NextDueIn(1000); ok {
		t.Fatal("NextDueIn with an empty queue")
	}
}

func TestPlayoutThinnedTemporal(t *testing.T) {
	for _, every := range []int{2, 4} {
		p := NewPlayout[int](PlayoutOptions{IntervalMs: frameI})
		var got []int
		next := 0
		for tm := 0.0; tm < 3000; tm += 4 {
			for float64(next)*frameI*float64(every)+20+float64((next*7)%5) <= tm {
				p.Push(next, float64(next)*frameI*float64(every), tm)
				next++
			}
			if f, ok := p.Pick(tm); ok {
				got = append(got, f)
			}
		}
		if p.LateDrops != 0 || len(got) <= next-3 || p.DelayMs() >= 60 {
			t.Fatalf("every %d: late %d drawn %d/%d delay %v", every, p.LateDrops, len(got), next, p.DelayMs())
		}
	}
}
