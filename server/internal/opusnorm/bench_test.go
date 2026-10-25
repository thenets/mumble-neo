package opusnorm

import (
	"fmt"
	"testing"
)

// Benchmarks per 20 ms of audio, the unit a Normaliser works in. Run with
// go test -bench . -run '^$' ./internal/opusnorm/; the numbers are in the
// package documentation.

func benchStream(b *testing.B, cfg encConfig, ms int, complexity ...int) {
	in := newCodec(b, cfg).stream(ms, 2*testRate)
	n, err := New(40000)
	if err != nil {
		b.Fatal(err)
	}
	defer n.Close()
	for _, c := range complexity {
		if err := n.in.encoderCtl(n.enc, ctlSetComplexity, c); err != nil {
			b.Fatal(err)
		}
	}
	units := uint64(ms / 10)
	b.ReportAllocs()
	b.ResetTimer()
	// b.N counts 20 ms frames of input (two 10 ms units each).
	for seq, i := uint64(0), 0; seq < 2*uint64(b.N); seq, i = seq+units, (i+1)%len(in) {
		if _, err := n.Push(in[i], seq); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	b.ReportMetric(float64(b.Elapsed().Microseconds())/float64(b.N), "µs/frame")
}

func BenchmarkPassThrough20ms(b *testing.B) {
	benchStream(b, encConfig{bitrate: 40000}, 20)
}

func BenchmarkSplit60ms(b *testing.B) {
	benchStream(b, encConfig{bitrate: 64000}, 60)
}

func BenchmarkReencode10ms(b *testing.B) {
	benchStream(b, encConfig{bitrate: 40000}, 10)
}

// The encoder's complexity setting against its cost. 10, libopus's default
// and what New uses, is not the slowest: libopus picks its modes
// differently by complexity.
func BenchmarkReencodeComplexity(b *testing.B) {
	for _, c := range []int{0, 5, 10} {
		b.Run(fmt.Sprint(c), func(b *testing.B) {
			benchStream(b, encConfig{bitrate: 40000}, 10, c)
		})
	}
}

func BenchmarkReencode60msSILK(b *testing.B) {
	benchStream(b, encConfig{bitrate: 16000, bandwidth: opusBandwidthWideband}, 60)
}

// BenchmarkNew is the cost of a Normaliser: a module instance with its
// memory, an encoder and a decoder.
func BenchmarkNew(b *testing.B) {
	if _, _, err := module(); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		n, err := New(40000)
		if err != nil {
			b.Fatal(err)
		}
		n.Close()
	}
}
