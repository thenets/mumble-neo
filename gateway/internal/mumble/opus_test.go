package mumble

import (
	"math"
	"testing"

	"github.com/mumble-neo/gateway/internal/opusprobe"
)

// TestOpusFrameUnits checks the duration table against RFC 6716 section 3.1.
//
// The table is exhaustive on purpose. A duration table with a hole in it fails as a
// silent undercount, which is exactly the kind of bug this function exists to prevent
// and which no end-to-end test can attribute: the audio still arrives, and every
// counter still moves.
func TestOpusFrameUnits(t *testing.T) {
	cases := []struct {
		name  string
		toc   byte
		count byte // the byte after the table of contents, where the count lives
		units uint64
	}{
		// Configurations 0-3: SILK narrowband at 10, 20, 40 and 60 ms.
		{"SILK NB 10ms", 0<<3 | 0, 0, 1},
		{"SILK NB 20ms", 1<<3 | 0, 0, 2},
		{"SILK NB 40ms", 2<<3 | 0, 0, 4},
		{"SILK NB 60ms", 3<<3 | 0, 0, 6},

		// Configurations 4-7 and 8-11 are the same durations at higher bandwidths, which
		// is exactly the detail that is easy to get wrong.
		{"SILK MB 20ms", 5<<3 | 0, 0, 2},
		{"SILK MB 60ms", 7<<3 | 0, 0, 6},
		{"SILK WB 10ms", 8<<3 | 0, 0, 1},
		{"SILK WB 20ms", 9<<3 | 0, 0, 2},
		{"SILK WB 40ms", 10<<3 | 0, 0, 4},
		{"SILK WB 60ms", 11<<3 | 0, 0, 6},

		// Configurations 12-15: hybrid at 10 and 20 ms.
		{"hybrid SWB 10ms", 12<<3 | 0, 0, 1},
		{"hybrid SWB 20ms", 13<<3 | 0, 0, 2},
		{"hybrid FB 10ms", 14<<3 | 0, 0, 1},
		{"hybrid FB 20ms", 15<<3 | 0, 0, 2},

		// Configurations 16-31: CELT, at 2.5, 5, 10 and 20 ms.
		{"CELT NB 2.5ms", 16<<3 | 0, 0, 1},
		{"CELT NB 5ms", 17<<3 | 0, 0, 1},
		{"CELT NB 10ms", 18<<3 | 0, 0, 1},
		{"CELT NB 20ms", 19<<3 | 0, 0, 2},
		{"CELT WB 20ms", 23<<3 | 0, 0, 2},
		{"CELT SWB 10ms", 26<<3 | 0, 0, 1},
		{"CELT FB 20ms", 31<<3 | 0, 0, 2},

		// The frame count code: one frame, two equal, two different, or arbitrary.
		{"two equal 20ms frames", 9<<3 | 1, 0, 4},
		{"two different 20ms frames", 9<<3 | 2, 0, 4},
		{"arbitrary, one frame", 9<<3 | 3, 0x01, 2},
		{"arbitrary, two frames", 15<<3 | 3, 0x02, 4},
		{"arbitrary, three frames", 15<<3 | 3, 0x03, 6},
		{"arbitrary, six 2.5ms frames", 16<<3 | 3, 0x06, 2},
		{"arbitrary, 63 2.5ms frames", 16<<3 | 3, 0x3F, 16},

		// The stereo bit is bit 2 of the table of contents and changes no duration.
		{"stereo CELT NB 20ms", 19<<3 | 4 | 0, 0, 2},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Two bytes rather than one: the arbitrary-count form reads the second one,
			// and a packet that has no second byte is a case of its own.
			packet := []byte{tc.toc, tc.count, 0x11, 0x22, 0x33}
			if got := opusFrameUnits(packet); got != tc.units {
				t.Errorf("opusFrameUnits(toc %#02x, count %#02x) = %d, want %d",
					tc.toc, tc.count, got, tc.units)
			}
		})
	}
}

// TestOpusFrameUnitsFallback pins the two cases where there is nothing to read.
func TestOpusFrameUnitsFallback(t *testing.T) {
	if got := opusFrameUnits(nil); got != opusDefaultFrameUnits {
		t.Errorf("an empty packet counted as %d units, want the %d unit default", got, opusDefaultFrameUnits)
	}
	// A single byte carrying the arbitrary-count code: the count is missing, so there
	// is nothing to count and one frame of the configuration's duration is the only
	// defensible answer. Configuration 9 is one 20 ms frame, hence two units.
	if got := opusFrameUnits([]byte{9<<3 | 3}); got != 2 {
		t.Errorf("a one-byte packet with the arbitrary-count code counted as %d units, want 2 (one 20 ms frame)", got)
	}
}

// TestOpusFrameUnitsAgainstLibopus checks the table against the encoder a real client
// uses, over a matrix of durations and bitrates.
//
// This is the test that would have caught the table being written from memory rather
// than from the RFC. libopus chooses its own configuration for each packet -- it moves
// between SILK and CELT, between bandwidths, and between the one-frame and
// arbitrary-count framings as the signal and the bitrate change -- so the only honest
// way to test a table of this shape is against what an encoder actually emits.
//
// Skipped when libopus cannot be loaded; the table test above still runs.
func TestOpusFrameUnitsAgainstLibopus(t *testing.T) {
	if !opusprobe.Available() {
		t.Skip("libopus is not available, so the duration table cannot be checked against a real encoder")
	}

	for _, channels := range []int{1, 2} {
		for _, bitrate := range []int{16000, 32000, 64000} {
			encoder, err := opusprobe.NewEncoder(bitrate, channels)
			if err != nil {
				t.Fatalf("encoder: %v", err)
			}
			decoder, err := opusprobe.NewDecoder()
			if err != nil {
				encoder.Close()
				t.Fatalf("decoder: %v", err)
			}

			// A few consecutive frames per duration, because libopus adapts: the first
			// frame of a stream and the fiftieth can be framed differently, and only the
			// steady state is what a sender would produce.
			for _, millis := range []int{10, 20, 40, 60} {
				pcm := make([]float32, millis*48*channels)
				for i := range pcm {
					pcm[i] = 0.3 * float32(math.Sin(2*math.Pi*300*float64(i)/48000))
				}
				for frame := 0; frame < 4; frame++ {
					packet, err := encoder.Encode(pcm)
					if err != nil {
						t.Fatalf("%d channels at %d bps: encode %d ms: %v", channels, bitrate, millis, err)
					}

					samples, err := decoder.PacketSamples(packet)
					if err != nil {
						t.Fatalf("%d channels at %d bps: %v", channels, bitrate, err)
					}
					want := unitsForSamples(samples)
					if got := opusFrameUnits(packet); got != want {
						t.Fatalf("%d channels at %d bps, a %d ms packet encoded as %d bytes with table of contents "+
							"0x%02x decodes to %d samples per channel, which is %d 10 ms units, but the table says %d",
							channels, bitrate, millis, len(packet), packet[0], samples, want, got)
					}
				}
			}

			encoder.Close()
			decoder.Close()
		}
	}
}

// unitsForSamples converts libopus's per-channel sample count into 10 ms units, using
// libopus's own answer rather than this package's table. 480 samples is 10 ms at
// 48 kHz.
func unitsForSamples(perChannel int) uint64 {
	units := (uint64(perChannel) + 240) / 480
	if units < 1 {
		return 1
	}
	return units
}
