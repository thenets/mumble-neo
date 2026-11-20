package camera

import (
	"fmt"
	"slices"
	"testing"
)

// Ported from web/src/video/cameraPlan.test.ts.

var testCfg = Config{MaxWidth: 1280, MaxHeight: 720, MaxFps: 30, MaxBitrate: 2_000_000}

func sumLayers(ls []LayerPlan) int {
	n := 0
	for _, l := range ls {
		n += l.Bitrate
	}
	return n
}

func label(s Step) string { return fmt.Sprintf("%dp%d", s.Height, s.Fps) }

func TestDims(t *testing.T) {
	cases := []struct{ w, h, short, maxL, maxS, ww, wh int }{
		{1280, 720, 540, 0, 0, 960, 540},
		{640, 480, 720, 0, 0, 640, 480},
		{720, 1280, 720, 1280, 720, 720, 1280},
		{1920, 1080, 720, 1280, 720, 1280, 720},
		// max_width x max_height in either orientation.
		{1080, 1920, 1080, 1280, 720, 720, 1280},
	}
	for _, c := range cases {
		w, h := Dims(c.w, c.h, c.short, c.maxL, c.maxS)
		if w != c.ww || h != c.wh {
			t.Errorf("Dims(%d,%d,%d,%d,%d) = %dx%d, want %dx%d", c.w, c.h, c.short, c.maxL, c.maxS, w, h, c.ww, c.wh)
		}
	}
	w, h := Dims(1278, 719, 360, 0, 0)
	if w%2 != 0 || h%2 != 0 {
		t.Errorf("odd dims %dx%d", w, h)
	}
	// Never upscaled.
	if w, h := Dims(320, 180, 720, 1280, 720); w != 320 || h != 180 {
		t.Errorf("upscaled: %dx%d", w, h)
	}
}

func TestLadderAuto720(t *testing.T) {
	l := Ladder(1280, 720, QualityAuto, testCfg)
	var got []string
	for _, s := range l {
		got = append(got, label(s))
	}
	want := []string{"720p30", "720p24", "540p30", "540p24", "360p30", "360p24", "360p20", "360p15", "180p15"}
	if !slices.Equal(got, want) {
		t.Fatalf("ladder %v, want %v", got, want)
	}
	if !slices.Equal(l[0].Layers, []LayerPlan{{1280, 720, 1_500_000}, {640, 360, 500_000}}) {
		t.Errorf("top layers %v", l[0].Layers)
	}
	if l[4].Layers[0].Width != 640 || l[4].Layers[1].Width != 320 || l[4].Layers[1].Height != 180 {
		t.Errorf("360p layers %v", l[4].Layers)
	}
	if !slices.Equal(l[len(l)-1].Layers, []LayerPlan{{320, 180, 150_000}}) {
		t.Errorf("last %v", l[len(l)-1].Layers)
	}
	for _, s := range l {
		if sumLayers(s.Layers) > testCfg.MaxBitrate {
			t.Errorf("step %v over budget", s)
		}
	}
}

func TestLadderPresets(t *testing.T) {
	top := func(q Quality) Step { return Ladder(1280, 720, q, testCfg)[0] }
	if s := top(QualityHigh); s.Width != 1280 || s.Height != 720 || s.Fps != 30 {
		t.Errorf("high %v", s)
	}
	if s := top(QualityMid); s.Width != 960 || s.Height != 540 || s.Fps != 30 || sumLayers(s.Layers) != 1_000_000 {
		t.Errorf("mid %v", s)
	}
	if s := top(QualityLow); s.Width != 640 || s.Height != 360 || s.Fps != 30 || sumLayers(s.Layers) != 500_000 {
		t.Errorf("low %v", s)
	}
	vl := Ladder(1280, 720, QualityVeryLow, testCfg)
	if len(vl) != 1 || vl[0].Width != 320 || vl[0].Height != 180 || vl[0].Fps != 15 || !slices.Equal(vl[0].Layers, []LayerPlan{{320, 180, 150_000}}) {
		t.Errorf("verylow %v", vl)
	}
	for q, capb := range map[Quality]int{QualityMid: 1_000_000, QualityLow: 500_000} {
		for _, s := range Ladder(1280, 720, q, testCfg) {
			if sumLayers(s.Layers) > capb {
				t.Errorf("%v: %v over %d", q, s, capb)
			}
		}
	}
	// An unknown preset is Auto.
	if s := Ladder(1280, 720, Quality(99), testCfg)[0]; s.Height != 720 {
		t.Errorf("unknown preset %v", s)
	}
}

func TestLadderServerLimits(t *testing.T) {
	l := Ladder(1280, 720, QualityAuto, Config{MaxWidth: 640, MaxHeight: 360, MaxFps: 15, MaxBitrate: 400_000})
	if l[0].Width != 640 || l[0].Height != 360 || l[0].Fps != 15 {
		t.Errorf("top %v", l[0])
	}
	for _, s := range l {
		if s.Fps > 15 || sumLayers(s.Layers) > 400_000 {
			t.Errorf("step %v over limits", s)
		}
	}
	if s := Ladder(1280, 720, QualityAuto, Config{})[0]; s.Width != 1280 || s.Height != 720 || s.Fps != 30 {
		t.Errorf("defaults %v", s)
	}
}

func TestLadderShapes(t *testing.T) {
	small := Ladder(640, 480, QualityAuto, testCfg)
	if small[0].Width != 640 || small[0].Height != 480 || small[0].Fps != 30 {
		t.Errorf("4:3 top %v", small[0])
	}
	seen := map[string]bool{}
	for _, s := range small {
		k := fmt.Sprintf("%dx%d@%d", s.Width, s.Height, s.Fps)
		if seen[k] {
			t.Errorf("duplicate step %s", k)
		}
		seen[k] = true
	}
	up := Ladder(720, 1280, QualityAuto, testCfg)
	if up[0].Width != 720 || up[0].Height != 1280 || up[0].Layers[1].Width != 360 || up[0].Layers[1].Height != 640 {
		t.Errorf("upright %v", up[0])
	}
	// A tiny capture: every point collapses to its own size; never empty.
	tiny := Ladder(320, 180, QualityAuto, testCfg)
	if len(tiny) == 0 || tiny[0].Width != 320 || tiny[0].Height != 180 || len(tiny[0].Layers) != 1 {
		t.Errorf("tiny %v", tiny)
	}
	for i := 1; i < len(Points); i++ {
		if Points[i].Bitrate >= Points[i-1].Bitrate {
			t.Errorf("points not ordered at %d", i)
		}
	}
}

func TestCaptureConstraints(t *testing.T) {
	cases := []struct {
		q    Quality
		cfg  Config
		want Capture
	}{
		{QualityAuto, testCfg, Capture{1280, 720, 30}},
		{QualityMid, testCfg, Capture{960, 540, 30}},
		{QualityVeryLow, testCfg, Capture{640, 360, 15}},
		{QualityAuto, Config{MaxWidth: 640, MaxHeight: 480, MaxFps: 20}, Capture{640, 480, 20}},
	}
	for _, c := range cases {
		if got := CaptureConstraints(c.q, c.cfg); got != c.want {
			t.Errorf("CaptureConstraints(%v,%v) = %v, want %v", c.q, c.cfg, got, c.want)
		}
	}
}

func TestViewCaps(t *testing.T) {
	cases := []struct {
		q     Quality
		short int
		want  ViewCap
	}{
		{QualityHigh, 360, ViewCap{0, 0, 0}},
		{QualityMid, 0, ViewCap{540, 30, 1_200_000}},
		{QualityLow, 0, ViewCap{360, 15, 500_000}},
		{QualityVeryLow, 0, ViewCap{180, 8, 150_000}},
		{QualityAuto, 270, ViewCap{270, 0, 0}},
	}
	for _, c := range cases {
		if got := ViewCapFor(c.q, c.short); got != c.want {
			t.Errorf("ViewCapFor(%v,%d) = %v, want %v", c.q, c.short, got, c.want)
		}
	}
	// An unmeasured tile asks for 360p under Auto.
	if got := TileCap(QualityAuto, 0, 0, 1280, 720); got.MaxShortSide != UnmeasuredShortSide {
		t.Errorf("unmeasured %v", got)
	}
	if got := TileCap(QualityAuto, 1920, 1080, 1280, 720); got.MaxShortSide != 0 {
		t.Errorf("large tile %v", got)
	}
}

func TestAutoShortSide(t *testing.T) {
	cases := []struct {
		w, h, dpr   float64
		cw, ch, out int
	}{
		{213, 120, 1, 1280, 720, 180},
		{284, 160, 1, 1280, 720, 360},
		{320, 180, 1, 1280, 720, 360},
		{320, 180, 2, 1280, 720, 360},
		{704, 396, 1, 1280, 720, 360},
		{400, 225, 1, 1280, 720, 360},
		{800, 450, 1, 1280, 720, 540},
		{800, 300, 1, 640, 480, 360},
		{1920, 1080, 1, 1280, 720, 0},
		{0, 0, 1, 1280, 720, 0},
	}
	for _, c := range cases {
		if got := AutoShortSide(c.w, c.h, c.dpr, c.cw, c.ch); got != c.out {
			t.Errorf("AutoShortSide(%v,%v,%v,%d,%d) = %d, want %d", c.w, c.h, c.dpr, c.cw, c.ch, got, c.out)
		}
	}
	// A small resize inside a step keeps the cap.
	first := ViewCapFor(QualityAuto, AutoShortSide(300, 300*9.0/16, 1, 1280, 720))
	for _, w := range []float64{310, 320, 330, 340} {
		if c := ViewCapFor(QualityAuto, AutoShortSide(w, w*9/16, 1, 1280, 720)); c != first {
			t.Errorf("width %v: cap %v != %v", w, c, first)
		}
	}
}
