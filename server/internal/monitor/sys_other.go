//go:build !unix

package monitor

import "time"

func processCPU() (time.Duration, bool) { return 0, false }

func diskSpace(string) (free, total uint64, ok bool) { return 0, 0, false }
