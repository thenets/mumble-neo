//go:build darwin || linux

package libneo

import "golang.org/x/sys/unix"

// MonoNow is the monotonic clock voice frames are stamped with
// (neo_voice_frame.recv_mono_ns), in nanoseconds: CLOCK_UPTIME_RAW on macOS,
// the clock behind mach_absolute_time and Swift's
// clock_gettime_nsec_np(CLOCK_UPTIME_RAW), so the app can compare it with
// its own audio timestamps; CLOCK_MONOTONIC on Linux.
func MonoNow() uint64 {
	var ts unix.Timespec
	if err := unix.ClockGettime(monoClock, &ts); err != nil {
		return monoFallback()
	}
	return uint64(ts.Nano())
}
