//go:build windows

package libneo

import (
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// QueryPerformanceCounter and QueryPerformanceFrequency, which x/sys/windows
// does not wrap. Neither fails on any supported Windows; a failure would still
// fall back to the process-relative clock rather than return garbage.
var (
	kernel32    = windows.NewLazySystemDLL("kernel32.dll")
	procQPC     = kernel32.NewProc("QueryPerformanceCounter")
	procQPF     = kernel32.NewProc("QueryPerformanceFrequency")
	qpcFreqOnce sync.Once
	qpcFreq     uint64 // ticks per second; 0 when unavailable
)

func qpcFrequency() uint64 {
	qpcFreqOnce.Do(func() {
		var f int64
		if r, _, _ := procQPF.Call(uintptr(unsafe.Pointer(&f))); r != 0 && f > 0 {
			qpcFreq = uint64(f)
		}
	})
	return qpcFreq
}

// MonoNow is the monotonic clock voice frames are stamped with
// (neo_voice_frame.recv_mono_ns), in nanoseconds: QueryPerformanceCounter
// scaled to nanoseconds, the clock behind WASAPI's QPC positions
// (IAudioCaptureClient::GetBuffer, IAudioClock::GetPosition) and .NET's
// Stopwatch.GetTimestamp, so the app can compare it with its own audio
// timestamps.
func MonoNow() uint64 {
	f := qpcFrequency()
	if f == 0 {
		return monoFallback()
	}
	var c int64
	if r, _, _ := procQPC.Call(uintptr(unsafe.Pointer(&c))); r == 0 || c < 0 {
		return monoFallback()
	}
	return qpcToNs(uint64(c), f)
}

// qpcToNs converts a QPC tick count at frequency f to nanoseconds without
// overflowing for any realistic uptime: whole seconds and the remainder are
// scaled apart.
func qpcToNs(c, f uint64) uint64 {
	return c/f*1e9 + c%f*1e9/f
}
