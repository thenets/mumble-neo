//go:build !darwin && !linux && !windows

package libneo

// MonoNow is the monotonic clock voice frames are stamped with, in
// nanoseconds (process-relative on this platform).
func MonoNow() uint64 { return monoFallback() }
