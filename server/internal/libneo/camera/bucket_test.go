package camera

import (
	"math"
	"testing"
)

func TestBucketRefillAndBurst(t *testing.T) {
	// 800 kbit/s = 100 bytes/ms; a 1 s window (frames are small).
	b := NewBucket(800_000, 1000, 1, 1)
	if b.Rate != 100 || b.Capacity != 100_000 {
		t.Fatalf("rate %v capacity %v", b.Rate, b.Capacity)
	}
	if lv := b.Level(0); lv != 100_000 {
		t.Fatalf("starts full: %v", lv)
	}
	b.Take(150_000, 0)
	if lv := b.Level(0); lv != -50_000 {
		t.Fatalf("goes below 0: %v", lv)
	}
	if lv := b.Level(1000); lv != 50_000 {
		t.Fatalf("refill after 1 s: %v", lv)
	}
	// Time going backwards changes nothing; never over capacity.
	if lv := b.Level(500); lv != 50_000 {
		t.Fatalf("backwards: %v", lv)
	}
	if lv := b.Level(10_000); lv != 100_000 {
		t.Fatalf("capped: %v", lv)
	}
}

func TestBucketMirrorFactorsAndLargeFrames(t *testing.T) {
	// The sender's mirror: 95% of the rate, 75% of the burst.
	b := NewBucket(2_000_000, 64<<10, 0.95, 0.75)
	if math.Abs(b.Rate-250*0.95) > 1e-9 || math.Abs(b.Capacity-250_000*0.75) > 1e-6 {
		t.Fatalf("rate %v capacity %v", b.Rate, b.Capacity)
	}
	// A largest frame longer than a second at the rate widens the window.
	big := NewBucket(80_000, 256<<10, 1, 1) // 10 bytes/ms
	want := 10 * (float64(256<<10+FrameOverhead)/10 + 1)
	if math.Abs(big.Capacity-want) > 1e-6 {
		t.Fatalf("capacity %v, want %v", big.Capacity, want)
	}
}

func TestFrameLimit(t *testing.T) {
	for _, c := range []struct{ in, out int }{{0, DefaultMaxFrameBytes}, {-1, DefaultMaxFrameBytes}, {256 << 10, 256 << 10}, {64 << 20, HardMaxFrameBytes}} {
		if got := FrameLimit(c.in); got != c.out {
			t.Errorf("FrameLimit(%d) = %d, want %d", c.in, got, c.out)
		}
	}
}
