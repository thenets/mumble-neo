package monitor

import (
	"math"
	"runtime"
	"runtime/metrics"
	"time"
)

// sysSample is one reading of the process and the machine. Zero / false
// fields are unknown on this platform.
type sysSample struct {
	cpu                time.Duration // process CPU time used so far
	cpuOK              bool
	load               [3]float64
	loadOK             bool
	rss, memTotal      uint64
	heap, runtimeBytes uint64
	goroutines         uint32
	gcCycles           uint64
	// gcPauseMax is the longest GC pause since the previous reading,
	// gcPauseP99 the 99th percentile since start.
	gcPauseMax, gcPauseP99 time.Duration
	diskFree, diskTotal    uint64
	diskOK                 bool
}

// sysReader reads a sysSample; the default reads the Go runtime, getrusage
// and /proc (tests replace it).
type sysReader func(dataDir string) sysSample

// runtimeReader is the default sysReader. It keeps the previous GC pause
// histogram to find the longest pause since the last call; one sampler
// goroutine calls it.
type runtimeReader struct {
	samples    []metrics.Sample
	prevCounts []uint64
}

func newRuntimeReader() *runtimeReader {
	names := []string{
		"/memory/classes/heap/objects:bytes",
		"/memory/classes/total:bytes",
		"/sched/goroutines:goroutines",
		"/gc/cycles/total:gc-cycles",
		"/sched/pauses/total/gc:seconds",
	}
	r := &runtimeReader{samples: make([]metrics.Sample, len(names))}
	for i, n := range names {
		r.samples[i].Name = n
	}
	return r
}

func (r *runtimeReader) read(dataDir string) sysSample {
	var s sysSample
	s.cpu, s.cpuOK = processCPU()
	s.load, s.loadOK = loadAvg()
	s.rss, s.memTotal = rssBytes(), systemMemory()
	s.diskFree, s.diskTotal, s.diskOK = diskSpace(dataDir)

	metrics.Read(r.samples)
	u64 := func(i int) uint64 {
		if r.samples[i].Value.Kind() == metrics.KindUint64 {
			return r.samples[i].Value.Uint64()
		}
		return 0
	}
	s.heap, s.runtimeBytes = u64(0), u64(1)
	s.goroutines = uint32(u64(2)) //nolint:gosec // goroutine counts fit
	if s.goroutines == 0 {
		s.goroutines = uint32(runtime.NumGoroutine()) //nolint:gosec
	}
	s.gcCycles = u64(3)
	if r.samples[4].Value.Kind() == metrics.KindFloat64Histogram {
		h := r.samples[4].Value.Float64Histogram()
		s.gcPauseMax, s.gcPauseP99 = pauseStats(h, r.prevCounts)
		r.prevCounts = append(r.prevCounts[:0], h.Counts...)
	}
	return s
}

// pauseStats returns the upper bound of the highest bucket that grew since
// prev (the longest pause since then) and the 99th percentile of h.
func pauseStats(h *metrics.Float64Histogram, prev []uint64) (maxSince, p99 time.Duration) {
	var total uint64
	for i, c := range h.Counts {
		total += c
		var was uint64
		if i < len(prev) {
			was = prev[i]
		}
		if c > was {
			maxSince = bucketTop(h, i)
		}
	}
	if total == 0 {
		return maxSince, 0
	}
	want := uint64(math.Ceil(float64(total) * 0.99))
	var seen uint64
	for i, c := range h.Counts {
		seen += c
		if seen >= want {
			return maxSince, bucketTop(h, i)
		}
	}
	return maxSince, 0
}

// bucketTop is bucket i's upper bound (its lower bound when that is +Inf).
func bucketTop(h *metrics.Float64Histogram, i int) time.Duration {
	v := h.Buckets[i+1]
	if math.IsInf(v, 1) {
		v = h.Buckets[i]
	}
	if math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return time.Duration(v * float64(time.Second))
}
