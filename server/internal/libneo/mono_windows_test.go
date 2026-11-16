//go:build windows

package libneo

import (
	"testing"
	"time"
)

func TestQPCToNs(t *testing.T) {
	for _, tc := range []struct{ c, f, want uint64 }{
		{0, 10_000_000, 0},
		{1, 10_000_000, 100},
		{10_000_000, 10_000_000, 1_000_000_000},
		{15_000_001, 10_000_000, 1_500_000_100},
		{3, 3_579_545, 838},
		// A year of uptime at 10 MHz: no overflow.
		{365 * 24 * 3600 * 10_000_000, 10_000_000, 365 * 24 * 3600 * 1_000_000_000},
	} {
		if got := qpcToNs(tc.c, tc.f); got != tc.want {
			t.Errorf("qpcToNs(%d, %d) = %d, want %d", tc.c, tc.f, got, tc.want)
		}
	}
}

// MonoNow is on QueryPerformanceCounter, not the process-relative fallback:
// the system clock has been running far longer than this test process.
func TestMonoNowIsQPC(t *testing.T) {
	if qpcFrequency() == 0 {
		t.Fatal("QueryPerformanceFrequency unavailable")
	}
	if now, fb := MonoNow(), monoFallback(); now <= fb {
		t.Fatalf("MonoNow %d is not ahead of the process clock %d", now, fb)
	}
	a := MonoNow()
	time.Sleep(5 * time.Millisecond)
	b := MonoNow()
	if d := time.Duration(b - a); b <= a || d < 4*time.Millisecond || d > time.Second {
		t.Fatalf("MonoNow advanced %v over a 5ms sleep", d)
	}
}
