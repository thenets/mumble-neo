package monitor

import (
	"bufio"
	"bytes"
	"os"
	"strconv"
	"strings"
)

// loadAvg reads /proc/loadavg.
func loadAvg() ([3]float64, bool) {
	var out [3]float64
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return out, false
	}
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return out, false
	}
	for i := range 3 {
		v, err := strconv.ParseFloat(f[i], 64)
		if err != nil {
			return out, false
		}
		out[i] = v
	}
	return out, true
}

// rssBytes reads VmRSS from /proc/self/status.
func rssBytes() uint64 { return procKB("/proc/self/status", "VmRSS:") }

// systemMemory reads MemTotal from /proc/meminfo.
func systemMemory() uint64 { return procKB("/proc/meminfo", "MemTotal:") }

// procKB finds "key   123 kB" in a /proc file and returns it in bytes.
func procKB(path, key string) uint64 {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, key) {
			continue
		}
		f := strings.Fields(line[len(key):])
		if len(f) == 0 {
			return 0
		}
		v, err := strconv.ParseUint(f[0], 10, 64)
		if err != nil {
			return 0
		}
		return v * 1024
	}
	return 0
}
