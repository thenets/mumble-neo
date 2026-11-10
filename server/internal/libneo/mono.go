package libneo

import "time"

var monoBase = time.Now()

// monoFallback is a process-relative monotonic clock, for platforms (or
// failures) without a system one.
func monoFallback() uint64 { return uint64(time.Since(monoBase)) }

// monoUs is MonoNow in microseconds (ping timestamps).
func monoUs() uint64 { return MonoNow() / 1000 }
