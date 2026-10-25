package opusprobe

import (
	"math"
	"testing"
)

// Decode returns the whole packet as interleaved stereo: two floats per
// sample, so a 20 ms packet is 2 x 960 floats, and the tone survives.
// (It used to return libopus's per-channel count of floats, the first half
// of the interleaved buffer: 10 ms of a 20 ms packet.)
func TestDecodeReturnsWholeStereoPacket(t *testing.T) {
	if err := Load(); err != nil {
		t.Skip(err)
	}
	enc, err := NewEncoder(64000, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	dec, err := NewDecoder()
	if err != nil {
		t.Fatal(err)
	}
	defer dec.Close()

	const n = SampleRate / 50 // 20 ms
	phase := 0.0
	var left []float32
	for range 50 {
		pcm := make([]float32, n)
		for i := range pcm {
			pcm[i] = float32(0.5 * math.Sin(phase))
			phase += 2 * math.Pi * 1000 / SampleRate
		}
		pkt, err := enc.Encode(pcm)
		if err != nil {
			t.Fatal(err)
		}
		out, err := dec.Decode(pkt)
		if err != nil {
			t.Fatal(err)
		}
		if len(out) != 2*n {
			t.Fatalf("Decode of a 20 ms packet returned %d floats, want %d (stereo interleaved)", len(out), 2*n)
		}
		for i := 0; i < len(out); i += 2 {
			left = append(left, out[i])
		}
	}
	// Zero crossings over the last half second: a 1000 Hz tone crosses 1000
	// times; a buffer cut in half would not.
	tail := left[len(left)-SampleRate/2:]
	crossings := 0
	for i := 1; i < len(tail); i++ {
		if (tail[i-1] < 0) != (tail[i] < 0) {
			crossings++
		}
	}
	if crossings < 950 || crossings > 1050 {
		t.Fatalf("decoded tone has %d zero crossings in 0.5 s, want about 1000", crossings)
	}
}
