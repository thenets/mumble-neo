package camera

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Ported from web/src/video/cameraRate.test.ts.

var (
	sCongested = LinkSample{BudgetDrops: 3, Fill: 0.5, Growth: 0.1}
	sSevere    = LinkSample{BudgetDrops: 5, Fill: 1.5, Growth: 0.5}
	sClean     = LinkSample{}
)

// rateSim is the engine around the controller: a ChangeScale starts a new
// controller at the new step from the state the old one left (a new
// CameraStart).
type rateSim struct {
	ladder   []Step
	rc       *RateController
	t        float64
	restarts []int
}

func newRateSim(q Quality) *rateSim {
	l := Ladder(1280, 720, q, testCfg)
	return &rateSim{ladder: l, rc: NewRateController(l, 0, nil)}
}

func (s *rateSim) step(ls LinkSample) Change {
	s.t += 1000
	r := s.rc.Sample(ls, s.t)
	if r == ChangeScale {
		st := s.rc.State
		s.restarts = append(s.restarts, st.Scale)
		s.rc = NewRateController(s.ladder, st.Scale, &st)
	}
	return r
}

func (s *rateSim) run(ls LinkSample, n int) {
	for range n {
		s.step(ls)
	}
}

func (s *rateSim) label() string {
	return fmt.Sprintf("%dp%d", s.ladder[s.rc.Index()].Height, s.rc.State.Fps)
}

func TestRateStartsAtCeiling(t *testing.T) {
	s := newRateSim(QualityAuto)
	st := s.rc.State
	if st.Scale != 0 || st.Fps != 30 || st.Bitrate != round(1_500_000*EncodeHeadroom) || st.Small != round(500_000*EncodeHeadroom) || st.Paused {
		t.Fatalf("initial %+v", st)
	}
}

func TestRateDownOrder(t *testing.T) {
	s := newRateSim(QualityAuto)
	top := s.rc.State.Bitrate
	if c := s.step(sCongested); c != ChangeRate {
		t.Fatalf("first congested: %v", c)
	}
	if s.rc.State.Bitrate != round(float64(top)*0.7) || s.rc.State.Fps != 30 {
		t.Fatalf("after one: %+v", s.rc.State)
	}
	var seen []string
	for len(s.restarts) == 0 && len(seen) < 20 {
		s.step(sCongested)
		seen = append(seen, s.label())
	}
	before := seen[:len(seen)-1]
	if !slices.Contains(before, "720p24") {
		t.Errorf("no in-place 720p24 before the resize: %v", seen)
	}
	for _, l := range before {
		if !strings.HasPrefix(l, "720p") {
			t.Errorf("left 720p before the restart: %v", seen)
		}
	}
	if !slices.Equal(s.restarts, []int{2}) {
		t.Fatalf("restarts %v", s.restarts)
	}
	labels := map[string]bool{}
	for range 40 {
		s.step(sCongested)
		labels[s.label()] = true
	}
	for _, w := range []string{"540p30", "540p24", "360p30", "360p24", "360p20", "360p15", "180p15"} {
		if !labels[w] {
			t.Errorf("never ran %s: %v", w, labels)
		}
	}
	if len(s.restarts) < 3 {
		t.Errorf("restarts %v", s.restarts)
	}
	for l := range labels {
		if strings.HasPrefix(l, "720p") || strings.HasPrefix(l, "540p") {
			if fps := strings.Split(l, "p")[1]; fps != "30" && fps != "24" {
				t.Errorf("%s below 24 fps above 360p", l)
			}
		}
	}
}

func TestRateLastStepHoldsFloor(t *testing.T) {
	s := newRateSim(QualityVeryLow)
	s.run(sCongested, 20)
	if s.label() != "180p15" || s.rc.State.Bitrate < 80_000 || s.rc.Simulcast() {
		t.Fatalf("%s %+v simulcast=%v", s.label(), s.rc.State, s.rc.Simulcast())
	}
}

func TestRateSeverePausesTop(t *testing.T) {
	s := newRateSim(QualityAuto)
	s.step(sSevere)
	if c := s.step(sSevere); c != ChangeRate || !s.rc.State.Paused {
		t.Fatalf("not paused: %v %+v", c, s.rc.State)
	}
	s.run(sClean, 12)
	if s.rc.State.Paused {
		t.Fatalf("still paused after a clean probe wait")
	}
}

func TestRateRecoveryOrder(t *testing.T) {
	s := newRateSim(QualityAuto)
	s.run(sCongested, 60)
	if s.label() != "180p15" {
		t.Fatalf("bottom %s", s.label())
	}
	s.run(sClean, 5)
	if s.label() != "180p15" {
		t.Fatalf("stepped up too soon: %s", s.label())
	}
	var labels []string
	for i := 0; i < 400 && s.label() != "720p30"; i++ {
		s.step(sClean)
		if len(labels) == 0 || labels[len(labels)-1] != s.label() {
			labels = append(labels, s.label())
		}
	}
	want := []string{"180p15", "360p15", "360p20", "360p24", "360p30", "540p24", "540p30", "720p24", "720p30"}
	if !slices.Equal(labels, want) {
		t.Fatalf("recovery %v, want %v", labels, want)
	}
}

func TestRateHysteresis(t *testing.T) {
	s := newRateSim(QualityLow)
	s.run(sCongested, 30)
	at := s.rc.Index()
	i := 0
	for s.rc.Index() == at && i < 100 {
		s.step(sClean)
		i++
	}
	if s.rc.Index() != at-1 || s.rc.State.UpWaitMs != UpWaitMs {
		t.Fatalf("up step: index %d (from %d), wait %v", s.rc.Index(), at, s.rc.State.UpWaitMs)
	}
	for s.rc.Index() != at && i < 200 {
		s.step(sCongested)
		i++
	}
	if s.rc.State.UpWaitMs != UpWaitMs*2 {
		t.Fatalf("wait not doubled: %v", s.rc.State.UpWaitMs)
	}
	t0 := s.t
	for s.rc.Index() == at && i < 400 {
		s.step(sClean)
		i++
	}
	if s.t-t0 < UpWaitMs*2 {
		t.Fatalf("second up step after %v ms", s.t-t0)
	}
	// Holding 10 s resets the wait.
	s.run(sClean, 11)
	if s.rc.State.UpWaitMs != UpWaitMs {
		t.Fatalf("wait not reset: %v", s.rc.State.UpWaitMs)
	}
}

func TestRateCut(t *testing.T) {
	s := newRateSim(QualityAuto)
	b, sm := s.rc.State.Bitrate, s.rc.State.Small
	s.rc.Cut()
	if s.rc.State.Bitrate != round(float64(b)*0.6) || s.rc.State.Small != round(float64(sm)*0.8) {
		t.Fatalf("cut %+v", s.rc.State)
	}
}

func TestRateSameSizeStepInPlace(t *testing.T) {
	l := Ladder(1280, 720, QualityAuto, testCfg)
	rc := NewRateController(l, 0, nil)
	now := 0.0
	var changes []Change
	for rc.Index() == 0 {
		now += 1000
		changes = append(changes, rc.Sample(sCongested, now))
	}
	// 720p30 -> 720p24 has the same size: taken in place.
	if rc.Index() != 1 || changes[len(changes)-1] != ChangeRate || rc.State.Fps != 24 {
		t.Fatalf("index %d, last %v, fps %d", rc.Index(), changes[len(changes)-1], rc.State.Fps)
	}
	// 720p24 -> 540p30: a resize.
	for {
		now += 1000
		c := rc.Sample(sCongested, now)
		if c == ChangeScale {
			if rc.State.Scale != 2 {
				t.Fatalf("scale %d", rc.State.Scale)
			}
			break
		}
		if now > 60_000 {
			t.Fatal("never resized")
		}
	}
}
