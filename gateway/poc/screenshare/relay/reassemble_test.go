package relay

import (
	"bytes"
	"errors"
	"testing"

	"github.com/mumble-neo/gateway/poc/screenshare/payload"
)

func chunk(t *testing.T, f payload.Frame, i int) payload.Chunk {
	t.Helper()
	parts, err := payload.Split(f, payload.MaxData)
	if err != nil {
		t.Fatal(err)
	}
	c, err := payload.Unmarshal(parts[i])
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// buildFrame makes a frame of exactly size bytes.
//
// An earlier version used bytes.Repeat(x, size), which produces 2*size bytes;
// two tests then built 1800-byte frames, expected them to be single-chunk, and
// failed for a reason that had nothing to do with what they were checking.
func buildFrame(seq uint16, size int) payload.Frame {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte(int(seq) + i)
	}
	return payload.Frame{
		Sequence: seq,
		Width:    320,
		Height:   180,
		Codec:    payload.CodecWebP,
		Data:     data,
	}
}

// The bug this guards: a frame split across several messages must not be
// declared complete when its first chunk lands.
func TestReassemblesMultiChunkFrame(t *testing.T) {
	var a reassembler
	f := buildFrame(1, 2500)

	total := (len(f.Data) + payload.MaxChunkData - 1) / payload.MaxChunkData
	if total < 2 {
		t.Fatalf("test frame of %d bytes should need several chunks, computed %d", len(f.Data), total)
	}

	for i := 0; i < total-1; i++ {
		if _, err := a.Add(chunk(t, f, i)); !errors.Is(err, errIncomplete) {
			t.Fatalf("chunk %d/%d returned %v, want errIncomplete", i+1, total, err)
		}
	}

	got, err := a.Add(chunk(t, f, total-1))
	if err != nil {
		t.Fatalf("final chunk: %v", err)
	}
	if !bytes.Equal(got.Data, f.Data) {
		t.Errorf("reassembled %d bytes, want %d", len(got.Data), len(f.Data))
	}
	if got.Width != f.Width || got.Height != f.Height || got.Codec != f.Codec {
		t.Errorf("metadata lost: %dx%d %s", got.Width, got.Height, got.Codec)
	}
	completed, abandoned := a.Counts()
	if completed != 1 || abandoned != 0 {
		t.Errorf("counts = completed %d abandoned %d, want 1 and 0", completed, abandoned)
	}
}

// A single-chunk frame is the common case at the ceiling resolution, and must
// complete on the first chunk rather than waiting for an index that never comes.
func TestReassemblesSingleChunkFrame(t *testing.T) {
	var a reassembler
	f := buildFrame(2, 900)
	if len(f.Data) > payload.MaxChunkData {
		t.Fatalf("frame of %d bytes should be one chunk", len(f.Data))
	}
	got, err := a.Add(chunk(t, f, 0))
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if !bytes.Equal(got.Data, f.Data) {
		t.Error("data mismatch")
	}
}

// A newer frame must discard the partial one rather than queueing it: the old
// frame's remaining chunks will never arrive, because the sender stopped.
func TestNewerFrameAbandonsPartial(t *testing.T) {
	var a reassembler
	first := buildFrame(10, 2500)
	second := buildFrame(11, 2500)

	// First chunk of the old frame only.
	if _, err := a.Add(chunk(t, first, 0)); !errors.Is(err, errIncomplete) {
		t.Fatalf("want errIncomplete, got %v", err)
	}

	// A chunk of a newer frame arrives: the partial one is abandoned.
	if _, err := a.Add(chunk(t, second, 0)); !errors.Is(err, errIncomplete) {
		t.Fatalf("want errIncomplete, got %v", err)
	}
	if completed, abandoned := a.Counts(); completed != 0 || abandoned != 1 {
		t.Errorf("counts = completed %d abandoned %d, want 0 and 1", completed, abandoned)
	}

	// And the newer frame can still complete normally afterwards.
	parts, _ := payload.Split(second, payload.MaxData)
	for i := 1; i < len(parts); i++ {
		c, _ := payload.Unmarshal(parts[i])
		if _, err := a.Add(c); !errors.Is(err, errIncomplete) && i < len(parts)-1 {
			t.Fatalf("chunk %d/%d: %v", i+1, len(parts), err)
		}
	}
	if completed, _ := a.Counts(); completed != 1 {
		t.Errorf("completed = %d, want 1", completed)
	}
}

// A duplicate chunk is what a reconnect looks like. It must be ignored rather
// than treated as a corruption.
func TestDuplicateChunkIsIgnored(t *testing.T) {
	var a reassembler
	f := buildFrame(3, 2500)
	c0 := chunk(t, f, 0)

	if _, err := a.Add(c0); !errors.Is(err, errIncomplete) {
		t.Fatalf("first: %v", err)
	}
	if _, err := a.Add(c0); !errors.Is(err, errIncomplete) {
		t.Fatalf("duplicate: %v", err)
	}

	// The frame should still complete with its remaining chunks.
	parts, _ := payload.Split(f, payload.MaxData)
	for i := 1; i < len(parts); i++ {
		c, _ := payload.Unmarshal(parts[i])
		if _, err := a.Add(c); err != nil && i == len(parts)-1 {
			t.Fatalf("final chunk: %v", err)
		}
	}
	if completed, _ := a.Counts(); completed != 1 {
		t.Errorf("completed = %d, want 1", completed)
	}
}

// A chunk claiming an index beyond its own declared count is malformed and must
// be refused, not used to grow the buffer past what was announced.
func TestOutOfRangeIndexIsRejected(t *testing.T) {
	var a reassembler
	f := buildFrame(4, 2500)
	c := chunk(t, f, 0)
	c.Chunk.Index = 99

	if _, err := a.Add(c); err == nil {
		t.Fatal("Add accepted an index far beyond the declared chunk count")
	}
}

// Several frames in a row must not contaminate each other.
func TestConsecutiveFramesStayIndependent(t *testing.T) {
	var a reassembler
	for seq := uint16(100); seq < 105; seq++ {
		f := buildFrame(seq, 2500)
		parts, _ := payload.Split(f, payload.MaxData)
		var last payload.Frame
		for i, p := range parts {
			c, _ := payload.Unmarshal(p)
			got, err := a.Add(c)
			if i == len(parts)-1 {
				if err != nil {
					t.Fatalf("frame %d final chunk: %v", seq, err)
				}
				last = got
			} else if !errors.Is(err, errIncomplete) {
				t.Fatalf("frame %d chunk %d: %v", seq, i, err)
			}
		}
		if last.Sequence != seq {
			t.Errorf("frame %d reassembled as %d", seq, last.Sequence)
		}
		if !bytes.Equal(last.Data, f.Data) {
			t.Errorf("frame %d data mismatch", seq)
		}
	}
}

func TestResetClearsStateAndCounters(t *testing.T) {
	var a reassembler
	f := buildFrame(5, 2500)
	if _, err := a.Add(chunk(t, f, 0)); !errors.Is(err, errIncomplete) {
		t.Fatal("expected incomplete")
	}
	a.Reset()

	if completed, abandoned := a.Counts(); completed != 0 || abandoned != 0 {
		t.Errorf("counts after Reset = %d/%d, want 0/0", completed, abandoned)
	}
	// With state cleared, a fresh single-chunk frame completes immediately.
	small := buildFrame(6, 900)
	if _, err := a.Add(chunk(t, small, 0)); err != nil {
		t.Errorf("Add after Reset: %v", err)
	}
}
