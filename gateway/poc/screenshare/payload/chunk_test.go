package payload

import (
	"bytes"
	"testing"
)

func TestSplitAndReassemble(t *testing.T) {
	frame := Frame{
		Sequence: 42,
		Width:    640,
		Height:   360,
		Codec:    CodecWebP,
		Data:     bytes.Repeat([]byte{0xAB, 0xCD}, 1500), // 3000 bytes, 4 chunks
	}

	parts, err := Split(frame, MaxData)
	if err != nil {
		t.Fatalf("Split: %v", err)
	}
	if len(parts) < 2 {
		t.Fatalf("a %d byte frame should need more than one chunk, got %d", len(frame.Data), len(parts))
	}
	for i, p := range parts {
		if len(p) > MaxData {
			t.Errorf("chunk %d is %d bytes, over the %d limit", i, len(p), MaxData)
		}
	}

	joined, err := Join(parts)
	if err != nil {
		t.Fatalf("Join: %v", err)
	}
	if !bytes.Equal(joined.Data, frame.Data) {
		t.Error("reassembled payload differs from the original")
	}
	if joined.Width != frame.Width || joined.Height != frame.Height {
		t.Errorf("dims = %dx%d, want %dx%d", joined.Width, joined.Height, frame.Width, frame.Height)
	}
	if joined.Codec != frame.Codec {
		t.Errorf("codec = %d, want %d", joined.Codec, frame.Codec)
	}
}

// A single-chunk frame must still round-trip, since small frames are the common
// case at the ceiling resolution.
func TestSingleChunkRoundTrip(t *testing.T) {
	frame := Frame{Sequence: 1, Width: 256, Height: 144, Codec: CodecWebP, Data: bytes.Repeat([]byte{7}, 900)}
	parts, err := Split(frame, MaxData)
	if err != nil {
		t.Fatalf("Split: %v", err)
	}
	if len(parts) != 1 {
		t.Fatalf("got %d chunks, want 1", len(parts))
	}
	joined, err := Join(parts)
	if err != nil {
		t.Fatalf("Join: %v", err)
	}
	if !bytes.Equal(joined.Data, frame.Data) || joined.Width != 256 {
		t.Errorf("round trip lost information: %+v", joined)
	}
}

// A frame that fits is still encoded as one chunk, not padded.
func TestSplitDoesNotPadASmallFrame(t *testing.T) {
	frame := Frame{Sequence: 9, Width: 10, Height: 10, Codec: CodecWebP, Data: []byte{1, 2, 3}}
	parts, err := Split(frame, MaxData)
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 1 || len(parts[0]) != HeaderLen+3 {
		t.Errorf("small frame produced %d chunk(s) of %d bytes", len(parts), len(parts[0]))
	}
}

// Join must reject inconsistent chunks rather than silently producing garbage: a
// viewer fed a half frame would otherwise render corruption that looks like a
// codec bug.
func TestJoinRejectsInconsistentChunks(t *testing.T) {
	good, err := Split(Frame{Sequence: 1, Width: 8, Height: 8, Codec: CodecWebP, Data: bytes.Repeat([]byte{1}, 2000)}, MaxData)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("gap in the sequence", func(t *testing.T) {
		parts := append([][]byte(nil), good...)
		parts = append(parts[:1], parts[2:]...)
		if _, err := Join(parts); err == nil {
			t.Error("Join accepted chunks with a gap")
		}
	})

	t.Run("no chunks", func(t *testing.T) {
		if _, err := Join(nil); err == nil {
			t.Error("Join accepted no chunks")
		}
	})

	t.Run("declared count disagrees with the number of chunks", func(t *testing.T) {
		parts := append([][]byte(nil), good...)
		// Claim one more chunk than was supplied.
		last, err := Unmarshal(parts[len(parts)-1])
		if err != nil {
			t.Fatal(err)
		}
		// Claim one more chunk than was actually supplied.
		last.Chunk.Count = byte(len(parts) + 1)
		enc, err := Marshal(last)
		if err != nil {
			t.Fatal(err)
		}
		parts[len(parts)-1] = enc
		if _, err := Join(parts); err == nil {
			t.Error("Join accepted a chunk count that disagrees with the input")
		}
	})

	t.Run("dimensions differ between chunks", func(t *testing.T) {
		parts := append([][]byte(nil), good...)
		last, _ := Unmarshal(parts[len(parts)-1])
		last.Frame.Width = 99
		enc, _ := Marshal(last)
		parts[len(parts)-1] = enc
		if _, err := Join(parts); err == nil {
			t.Error("Join accepted chunks describing different frames")
		}
	})
}

// Chunks arrive over a reliable, ordered TCP control channel, so out-of-order
// delivery is not expected. But a viewer should still be able to tell, cheaply,
// that a chunk belongs to a newer frame than the one it is assembling.
func TestChunkCarriesFrameIdentity(t *testing.T) {
	parts, err := Split(Frame{Sequence: 7, Width: 8, Height: 8, Codec: CodecWebP, Data: bytes.Repeat([]byte{2}, 1500)}, MaxData)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[uint16]int{}
	for i, p := range parts {
		f, err := Unmarshal(p)
		if err != nil {
			t.Fatalf("chunk %d: %v", i, err)
		}
		seen[f.Chunk.Sequence]++
		if f.Chunk.Index != uint16(i) {
			t.Errorf("chunk %d carries index %d", i, f.Chunk.Index)
		}
	}
	if len(seen) != 1 {
		t.Errorf("chunks disagree on the frame sequence: %v", seen)
	}
}
