//go:build unix

package monitor

import (
	"time"

	"golang.org/x/sys/unix"
)

// processCPU is the CPU time (user + system) the process has used.
func processCPU() (time.Duration, bool) {
	var ru unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &ru); err != nil {
		return 0, false
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano()), true
}

// diskSpace is the free (available to us) and total bytes of the file
// system holding dir.
func diskSpace(dir string) (free, total uint64, ok bool) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, 0, false
	}
	bs := uint64(st.Bsize) //nolint:gosec // block sizes are positive
	return uint64(st.Bavail) * bs, uint64(st.Blocks) * bs, true
}
