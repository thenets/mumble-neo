package payload

import (
	"bytes"
	"errors"
	"testing"
)

// maxData is Mumble's own ceiling, not ours: PluginDataTransmission::data is
// capped at MAX_DATA_LENGTH (1000) in src/MumbleConstants.h and the server drops
// anything larger without a word.
const maxData = MaxData

func oneChunk(f Frame) Chunk {
	return Chunk{Frame: f, Chunk: ChunkRef{Sequence: f.Sequence, Index: 0, Count: 1}}
}

func TestRoundTripPreservesEverything(t *testing.T) {
	in := Chunk{
		Frame: Frame{Sequence: 1234, Width: 640, Height: 360, Codec: CodecWebP,
			Data: []byte{0xff, 0xd8, 0xff, 0xe0, 0x42, 0x43}},
		Chunk: ChunkRef{Sequence: 1234, Index: 0, Count: 1},
	}

	enc, err := Marshal(in)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	out, err := Unmarshal(enc)
	if err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}

	if out.Frame.Sequence != in.Frame.Sequence {
		t.Errorf("sequence = %d, want %d", out.Frame.Sequence, in.Frame.Sequence)
	}
	if out.Frame.Width != in.Frame.Width || out.Frame.Height != in.Frame.Height {
		t.Errorf("dims = %dx%d, want %dx%d", out.Frame.Width, out.Frame.Height, in.Frame.Width, in.Frame.Height)
	}
	if !bytes.Equal(out.Frame.Data, in.Frame.Data) {
		t.Errorf("data = % x, want % x", out.Frame.Data, in.Frame.Data)
	}
	if out.Frame.Codec != in.Frame.Codec {
		t.Errorf("codec = %s, want %s", out.Frame.Codec, in.Frame.Codec)
	}
	if out.Chunk.Index != 0 || out.Chunk.Count != 1 {
		t.Errorf("chunk ref = %+v, want index 0 of 1", out.Chunk)
	}
}

// Marshal must refuse anything the server would drop, so the failure happens on
// our side with a useful message rather than silently at the far end.
func TestMarshalRejectsOversizedPayload(t *testing.T) {
	oversized := Frame{Sequence: 1, Width: 640, Height: 360, Codec: CodecWebP,
		Data: bytes.Repeat([]byte{0xab}, MaxChunkData+1)}
	if _, err := Marshal(oneChunk(oversized)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("Marshal of %d bytes returned %v, want ErrTooLarge", len(oversized.Data), err)
	}
}

// The exact boundary is worth pinning: 1000 must encode, 1001 must not.
func TestMaxDataBoundaryIsExact(t *testing.T) {
	atLimit := Frame{Sequence: 1, Width: 320, Height: 180, Codec: CodecWebP,
		Data: bytes.Repeat([]byte{0x5a}, maxData-HeaderLen)}
	enc, err := Marshal(oneChunk(atLimit))
	if err != nil {
		t.Fatalf("Marshal of exactly %d bytes failed: %v", maxData, err)
	}
	if len(enc) != maxData {
		t.Errorf("encoded length = %d, want exactly %d", len(enc), maxData)
	}

	overLimit := atLimit
	overLimit.Data = bytes.Repeat([]byte{0x5a}, maxData-HeaderLen+1)
	if _, err := Marshal(oneChunk(overLimit)); !errors.Is(err, ErrTooLarge) {
		t.Errorf("Marshal of %d bytes returned %v, want ErrTooLarge", maxData+1, err)
	}
}

func TestMarshalRejectsInvalidFrames(t *testing.T) {
	cases := map[string]struct {
		frame Frame
		want  error
	}{
		"no data":        {Frame{Sequence: 1, Width: 1, Height: 1, Codec: CodecWebP}, ErrNoData},
		"zero width":     {Frame{Sequence: 1, Width: 0, Height: 1, Codec: CodecWebP, Data: []byte{1}}, ErrBadDims},
		"zero height":    {Frame{Sequence: 1, Width: 1, Height: 0, Codec: CodecWebP, Data: []byte{1}}, ErrBadDims},
		"unknown codec":  {Frame{Sequence: 1, Width: 1, Height: 1, Codec: Codec(99), Data: []byte{1}}, ErrBadCodec},
		"width too big":  {Frame{Sequence: 1, Width: MaxDimension + 1, Height: 1, Codec: CodecWebP, Data: []byte{1}}, ErrBadDims},
		"height too big": {Frame{Sequence: 1, Width: 1, Height: MaxDimension + 1, Codec: CodecWebP, Data: []byte{1}}, ErrBadDims},
	}
	for name, tc := range cases {
		if _, err := Marshal(oneChunk(tc.frame)); !errors.Is(err, tc.want) {
			t.Errorf("%s: Marshal returned %v, want %v", name, err, tc.want)
		}
	}
}

// A chunk whose index is not below its declared count is malformed, and accepting
// it would let a broken frame assemble into something plausible.
func TestMarshalRejectsOutOfRangeChunkIndex(t *testing.T) {
	f := Frame{Sequence: 1, Width: 8, Height: 8, Codec: CodecWebP, Data: bytes.Repeat([]byte{1}, 200)}
	if _, err := Marshal(Chunk{Frame: f, Chunk: ChunkRef{Sequence: 1, Index: 5, Count: 5}}); err == nil {
		t.Error("Marshal accepted index 5 of 5")
	}
	if _, err := Marshal(Chunk{Frame: f, Chunk: ChunkRef{Sequence: 1, Index: 0, Count: 0}}); err == nil {
		t.Error("Marshal accepted a chunk count of zero")
	}
}

// Unmarshal gets bytes off a network. Every malformed shape must be an error,
// never a panic.
func TestUnmarshalRejectsMalformed(t *testing.T) {
	valid, err := Marshal(oneChunk(Frame{Sequence: 7, Width: 2, Height: 2, Codec: CodecWebP, Data: []byte{9, 9}}))
	if err != nil {
		t.Fatal(err)
	}

	withHeaderChange := func(off int, val byte) []byte {
		b := append([]byte(nil), valid...)
		b[off] = val
		return b
	}
	// width and height are uint16, so zeroing a field means zeroing both of its
	// bytes. Zeroing only the high byte leaves the low byte set and the field
	// valid, which is exactly what happened when this test was first written.
	zeroField := func(off int) []byte {
		b := append([]byte(nil), valid...)
		b[off], b[off+1] = 0, 0
		return b
	}

	cases := map[string][]byte{
		"empty":                {},
		"shorter than header":  valid[:HeaderLen-1],
		"header only, no data": valid[:HeaderLen],
		"unknown version":      withHeaderChange(0, 0xfe),
		"unknown codec":        withHeaderChange(7, 99),
		"zero width":           zeroField(3),
		"zero height":          zeroField(5),
		"chunk count zero":     withHeaderChange(8, 0),
		"chunk index past end": withHeaderChange(9, 5),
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
	enc, err := Marshal(oneChunk(Frame{Sequence: 1, Width: 4, Height: 4, Codec: CodecWebP, Data: []byte{1, 2, 3}}))
	if err != nil {
		t.Fatal(err)
	}
	f, err := Unmarshal(enc)
	if err != nil {
		t.Fatal(err)
	}
	enc[HeaderLen] = 0xff
	if f.Frame.Data[0] == 0xff {
		t.Error("Unmarshal aliased the caller's buffer")
	}
}

func TestCodecNamesAndTypes(t *testing.T) {
	if CodecWebP.ContentType() != "image/webp" {
		t.Errorf("WebP content type = %q", CodecWebP.ContentType())
	}
	if CodecJPEG.ContentType() != "image/jpeg" {
		t.Errorf("JPEG content type = %q", CodecJPEG.ContentType())
	}
	if got, err := CodecFromContentType("image/webp"); err != nil || got != CodecWebP {
		t.Errorf("CodecFromContentType(image/webp) = %s, %v", got, err)
	}
	if _, err := CodecFromContentType("image/gif"); err == nil {
		t.Error("CodecFromContentType accepted an unsupported type")
	}
}

func BenchmarkMarshal(b *testing.B) {
	c := oneChunk(Frame{Sequence: 1, Width: 640, Height: 360, Codec: CodecWebP, Data: make([]byte, 900)})
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := Marshal(c); err != nil {
			b.Fatal(err)
		}
	}
}
