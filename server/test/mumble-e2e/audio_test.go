package main

import (
	"math"
	"math/rand/v2"
	"testing"
)

func sine(hz, amp float64, n int) []float32 {
	g := &toneGen{hz: hz, amp: amp}
	return g.frame(n)
}

func TestAnalyzeDetectsTheTone(t *testing.T) {
	r := analyze(0, sine(440, 0.3, SampleRate), 440)
	if !r.Detected || math.Abs(r.PeakHz-440) > 2 {
		t.Fatalf("440 Hz sine: %+v", r)
	}
}

func TestAnalyzeRejects(t *testing.T) {
	noise := make([]float32, SampleRate)
	rng := rand.New(rand.NewPCG(1, 2))
	for i := range noise {
		noise[i] = float32(rng.NormFloat64() * 0.1)
	}
	half := sine(440, 0.3, SampleRate/4) // a quarter second: too little audio
	cases := map[string]ToneResult{
		"other frequency": analyze(0, sine(660, 0.3, SampleRate), 440),
		"noise":           analyze(0, noise, 440),
		"too quiet":       analyze(0, sine(440, 0.001, SampleRate), 440),
		"too short":       analyze(0, half, 440),
		"silence":         analyze(0, make([]float32, SampleRate), 440),
	}
	for name, r := range cases {
		if r.Detected {
			t.Errorf("%s: detected: %+v", name, r)
		}
	}
}

func TestToneGenIsContinuous(t *testing.T) {
	g := &toneGen{hz: 440, amp: 0.3}
	var all []float32
	for range 50 {
		all = append(all, g.frame(SampleRate/50)...)
	}
	r := analyze(0, all, 440)
	if !r.Detected || r.Ratio < 0.9 {
		t.Fatalf("50 frames of 20 ms: %+v", r)
	}
}
