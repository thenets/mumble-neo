//go:build !linux

package monitor

func loadAvg() ([3]float64, bool) { return [3]float64{}, false }

func rssBytes() uint64 { return 0 }

func systemMemory() uint64 { return 0 }
