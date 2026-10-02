package payload

import (
	"bytes"
	"testing"
)

// The hard ceiling is Mumble's, not ours: PluginDataTransmission::data is
// capped at MAX_DATA_LENGTH (1000) in src/MumbleConstants.h and the server drops
// anything larger without a word.
const maxData = MaxData

func TestRoundTripPreservesEverything(t *testing.T) {
	jpg := []byte{0xff, 0xd8, 0xff, 0xe0, 0x42, 0x43}
	in := Frame{
		Sequence: 1234,
		Width:    640,
		Height:   360,
		JPEG:     jpg,
	}

	enc, err := Marshal(in)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	out, err := Unmarshal(enc)
	if err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}

	if out.Sequence != in.Sequence {
		t.Errorf("Sequence = %d, want %d", out.Sequence, in.Sequence)
	}
	if out.Width != in.Width || out.Height != in.Height {
		t.Errorf("dims = %dx%d, want %dx%d", out.Width, out.Height, in.Width, in.Height)
	}
	if !bytes.Equal(out.JPEG, in.JPEG) {
		t.Errorf("JPEG = % x, want % x", out.JPEG, in.JPEG)
	}
}

// Marshal must refuse anything the server would drop, so the failure happens on
// our side with a useful message rather than silently at the far end.
func TestMarshalRejectsOversizedPayload(t *testing.T) {
	oversized := Frame{
		Sequence: 1,
		Width:    640,
		Height:   360,
		JPEG:     bytes.Repeat([]byte{0xab}, MaxJPEGBytes+1),
	}
	if _, err := Marshal(oversized); err == nil {
		t.Fatalf("Marshal accepted %d JPEG bytes; the server caps the whole message at %d",
			len(oversized.JPEG), maxData)
	}
}

// The exact boundary is worth pinning: 1000 must encode, 1001 must not.
func TestMaxDataBoundaryIsExact(t *testing.T) {
	atLimit := Frame{
		Sequence: 1, Width: 320, Height: 180,
		JPEG: bytes.Repeat([]byte{0x5a}, maxData-HeaderLen),
	}
	enc, err := Marshal(atLimit)
	if err != nil {
		t.Fatalf("Marshal of exactly %d bytes failed: %v", maxData, err)
	}
	if len(enc) != maxData {
		t.Errorf("encoded length = %d, want exactly %d", len(enc), maxData)
	}

	overLimit := atLimit
	overLimit.JPEG = bytes.Repeat([]byte{0x5a}, maxData-HeaderLen+1)
	if _, err := Marshal(overLimit); err == nil {
		t.Errorf("Marshal accepted %d bytes; the server would drop it", maxData+1)
	}
}

// Width and height are uint16, so a browser reporting an absurd resolution would
// wrap silently rather than error. The encoder must catch it before that happens,
// because a wrapped dimension makes the frame undecodable in a way that looks like
// corruption rather than a bad input.
func TestMarshalRejectsOversizedDimensions(t *testing.T) {
	huge := Frame{Sequence: 1, Width: MaxDimension + 1, Height: 1, JPEG: []byte{1}}
	if _, err := Marshal(huge); err == nil {
		t.Errorf("Marshal accepted width %d, above the maximum of %d", huge.Width, MaxDimension)
	}
	tall := Frame{Sequence: 1, Width: 1, Height: MaxDimension + 1, JPEG: []byte{1}}
	if _, err := Marshal(tall); err == nil {
		t.Errorf("Marshal accepted height %d, above the maximum of %d", tall.Height, MaxDimension)
	}
}

func TestMarshalRejectsEmptyAndZeroDims(t *testing.T) {
	cases := map[string]Frame{
		"no jpeg":     {Sequence: 1, Width: 1, Height: 1},
		"zero width":  {Sequence: 1, Width: 0, Height: 1, JPEG: []byte{1}},
		"zero height": {Sequence: 1, Width: 1, Height: 0, JPEG: []byte{1}},
	}
	for name, f := range cases {
		if _, err := Marshal(f); err == nil {
			t.Errorf("%s: Marshal accepted an invalid frame", name)
		}
	}
}

// Unmarshal gets bytes off a network. Every malformed shape must be an error,
// never a panic.
func TestUnmarshalRejectsMalformed(t *testing.T) {
	valid, err := Marshal(Frame{Sequence: 7, Width: 2, Height: 2, JPEG: []byte{9, 9}})
	if err != nil {
		t.Fatal(err)
	}

	cases := map[string][]byte{
		"empty":                {},
		"shorter than header":  valid[:HeaderLen-1],
		"header only, no jpeg": valid[:HeaderLen],
		"unknown version":      append([]byte{0xfe}, valid[1:]...),
		"zero width in header": func() []byte {
			b := append([]byte(nil), valid...)
			b[3], b[4] = 0, 0
			return b
		}(),
	}

	for name, b := range cases {
		if _, err := Unmarshal(b); err == nil {
			t.Errorf("%s: Unmarshal accepted malformed input % x", name, b)
		}
	}
}

// Unmarshal must not alias the input buffer, or a caller reusing a read buffer
// would silently mutate previously returned frames.
func TestUnmarshalCopiesPayload(t *testing.T) {
	enc, err := Marshal(Frame{Sequence: 1, Width: 4, Height: 4, JPEG: []byte{1, 2, 3}})
	if err != nil {
		t.Fatal(err)
	}
	f, err := Unmarshal(enc)
	if err != nil {
		t.Fatal(err)
	}
	enc[HeaderLen] = 0xff
	if f.JPEG[0] == 0xff {
		t.Error("Unmarshal aliased the caller's buffer")
	}
}

func BenchmarkMarshal(b *testing.B) {
	f := Frame{Sequence: 1, Width: 640, Height: 360, JPEG: make([]byte, 900)}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := Marshal(f); err != nil {
			b.Fatal(err)
		}
	}
}
