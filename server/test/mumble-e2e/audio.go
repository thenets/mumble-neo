package main

import (
	"bufio"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"math/cmplx"
	"os"
	"strconv"
)

// SampleRate is the rate everything here works at: Opus decodes to 48 kHz,
// and the recording is taken at 48 kHz.
const SampleRate = 48000

// fftSize is the analysis window: the first 32768 samples (0.68 s) of each
// second, a resolution of 1.46 Hz.
const fftSize = 1 << 15

// ToneResult is the analysis of one second of audio.
type ToneResult struct {
	Second   int     `json:"s"`
	Samples  int     `json:"n"`
	RMS      float64 `json:"rms"`
	PeakHz   float64 `json:"peak_hz"`
	Ratio    float64 `json:"ratio"` // share of the energy within +-5 Hz of the peak
	Detected bool    `json:"ok"`
}

// Detection thresholds: the peak within toneTolerance of the expected
// frequency, at least minToneRatio of the energy around it, and the signal
// above minRMS (about -50 dBFS).
const (
	toneTolerance = 10.0
	minToneRatio  = 0.5
	minRMS        = 0.003
	minSamples    = SampleRate / 2
)

// analyze looks for the expected tone in one second of mono samples.
func analyze(second int, samples []float32, expectHz float64) ToneResult {
	r := ToneResult{Second: second, Samples: len(samples)}
	if len(samples) == 0 {
		return r
	}
	var sumsq float64
	for _, s := range samples {
		sumsq += float64(s) * float64(s)
	}
	r.RMS = math.Sqrt(sumsq / float64(len(samples)))
	if len(samples) < minSamples || r.RMS < 1e-6 {
		return r
	}
	buf := make([]complex128, fftSize)
	n := min(len(samples), fftSize)
	for i := 0; i < n; i++ {
		// Hann window, so the energy of a tone stays in a few bins.
		w := 0.5 - 0.5*math.Cos(2*math.Pi*float64(i)/float64(n-1))
		buf[i] = complex(float64(samples[i])*w, 0)
	}
	fft(buf)
	binHz := float64(SampleRate) / fftSize
	lo, hi := int(50/binHz), int(4000/binHz)
	var total float64
	peak, peakPow := 0, 0.0
	pow := make([]float64, fftSize/2)
	for i := 1; i < fftSize/2; i++ {
		p := real(buf[i])*real(buf[i]) + imag(buf[i])*imag(buf[i])
		pow[i] = p
		total += p
		if i >= lo && i <= hi && p > peakPow {
			peak, peakPow = i, p
		}
	}
	r.PeakHz = float64(peak) * binHz
	band := int(5/binHz) + 1
	var near float64
	for i := max(1, peak-band); i <= min(fftSize/2-1, peak+band); i++ {
		near += pow[i]
	}
	if total > 0 {
		r.Ratio = near / total
	}
	r.Detected = math.Abs(r.PeakHz-expectHz) <= toneTolerance && r.Ratio >= minToneRatio && r.RMS >= minRMS
	return r
}

// fft is an in-place radix-2 Cooley-Tukey FFT; len(a) must be a power of 2.
func fft(a []complex128) {
	n := len(a)
	for i, j := 1, 0; i < n; i++ {
		bit := n >> 1
		for ; j&bit != 0; bit >>= 1 {
			j ^= bit
		}
		j ^= bit
		if i < j {
			a[i], a[j] = a[j], a[i]
		}
	}
	for size := 2; size <= n; size <<= 1 {
		w := cmplx.Exp(complex(0, -2*math.Pi/float64(size)))
		for start := 0; start < n; start += size {
			wk := complex(1, 0)
			for k := 0; k < size/2; k++ {
				u, v := a[start+k], a[start+k+size/2]*wk
				a[start+k], a[start+k+size/2] = u+v, u-v
				wk *= w
			}
		}
	}
}

// analyzeRecording reads a raw s16le mono 48 kHz recording and analyses each
// whole second. offset is added to the second numbers (the recording's start
// on the run's timeline).
func analyzeRecording(path string, offset int, expectHz float64) ([]ToneResult, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<16)
	raw := make([]byte, SampleRate*2)
	samples := make([]float32, SampleRate)
	var out []ToneResult
	for sec := 0; ; sec++ {
		if _, err := io.ReadFull(r, raw); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return out, nil
			}
			return out, err
		}
		for i := range samples {
			samples[i] = float32(int16(binary.LittleEndian.Uint16(raw[2*i:]))) / 32768
		}
		out = append(out, analyze(sec+offset, samples, expectHz))
	}
}

// toneMain is the "tone" subcommand: an endless sine as raw s16le mono
// 48 kHz on stdout, for pacat to play into the client's microphone sink. The
// pipe paces it: pacat reads only as fast as PulseAudio plays.
//
// (PulseAudio's module-sine-source would be simpler, but it hands its
// readers audio in blocks of about two seconds, so Mumble sends 100 packets
// every 2 s instead of 50 every second.)
func toneMain(args []string) {
	hz := 440.0
	if len(args) > 0 {
		if v, err := strconv.ParseFloat(args[0], 64); err == nil {
			hz = v
		}
	}
	g := &toneGen{hz: hz, amp: 0.3}
	w := bufio.NewWriterSize(os.Stdout, 3840)
	out := make([]byte, 2*SampleRate/100)
	for {
		for i, s := range g.frame(SampleRate / 100) {
			binary.LittleEndian.PutUint16(out[2*i:], uint16(int16(s*32767)))
		}
		if _, err := w.Write(out); err != nil {
			return
		}
		if err := w.Flush(); err != nil {
			return
		}
	}
}

// toneGen makes a continuous sine, one 20 ms frame at a time.
type toneGen struct {
	hz, amp, phase float64
}

func (g *toneGen) frame(n int) []float32 {
	out := make([]float32, n)
	step := 2 * math.Pi * g.hz / SampleRate
	for i := range out {
		out[i] = float32(g.amp * math.Sin(g.phase))
		g.phase += step
		if g.phase > 2*math.Pi {
			g.phase -= 2 * math.Pi
		}
	}
	return out
}
