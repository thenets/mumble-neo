// Package payload is the wire format for screen-share frames.
//
// This is deliberately not the official Mumble screen-share framing. That plugin's
// source is no longer available, so there is nothing authoritative to copy, and
// interop with desktop clients is a separate decision this PoC does not make.
//
// # Format
//
//	byte 0      format version
//	bytes 1-2  sequence of the whole frame, big endian
//	bytes 3-4  width, big endian
//	bytes 5-6  height, big endian
//	byte 7      codec
//	byte 8      chunk count for this frame
//	bytes 9-10  chunk index, big endian
//	bytes 11-   this chunk's data
//
// # Why chunking is not optional
//
// Mumble caps PluginDataTransmission.data at 1000 bytes, and that cap is a
// compile-time constant in murmur (src/MumbleConstants.h), so no server can be
// asked for more.
//
// Measured in this environment against a representative screen image, using the
// browser's own encoders:
//
//	 256x144  WebP q0.2      986 bytes   fits in one message
//	 320x180  WebP q0.3     1194 bytes   needs 2
//	 480x270  WebP q0.5     1816 bytes   needs 2
//	 854x480  WebP q0.5     3004 bytes   needs 4
//	1280x720  WebP q0.5     5340 bytes   needs 6
//
// JPEG is not usable at any tested resolution: even 160x90 at quality 0.2 is
// 1080 bytes. WebP is two to three times smaller on screen content, so it is the
// codec here even though it is not what the official plugin uses.
//
// So one frame is usually several messages. That interacts with Mumble's plugin
// message rate limit -- bytes per second is capped at roughly
// (pluginmessagelimit x 1000), and frames per second is that divided by the frame
// size -- which is why the pacer counts messages rather than frames.
package payload

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// MaxData is Mumble's hard cap on PluginDataTransmission.data, from
	// src/MumbleConstants.h in mumble-voip/mumble v1.5.901. Not configurable on
	// any server, which is the reason this package exists in the shape it does.
	MaxData = 1000

	// version is this package's format revision.
	version = 1

	// HeaderLen is the fixed prefix: version, sequence, width, height, codec,
	// chunk count, chunk index.
	HeaderLen = 11

	// MaxChunkData is the largest chunk payload that leaves room for the header.
	MaxChunkData = MaxData - HeaderLen

	// MaxChunkCount bounds the chunk index so it fits the uint16 field. At 6
	// chunks for 720p there is enormous headroom.
	MaxChunkCount = 255

	// MaxDimension is the largest width or height accepted. Large enough for any
	// screen, small enough that the uint16 fields cannot overflow silently.
	MaxDimension = 16384
)

// Codec identifies how the frame data is encoded. Every browser can both produce
// and display these without a decoder dependency.
type Codec byte

const (
	// CodecJPEG is Mumble's historical choice. Measured 2-3x larger than WebP on
	// screen content and unable to fit the message limit at useful sizes, but
	// listed for completeness and for interop experiments.
	CodecJPEG Codec = 1
	// CodecWebP is what this PoC uses. Canvas produces it and an <img> decodes it
	// natively, so it costs no dependency.
	CodecWebP Codec = 2
)

func (c Codec) String() string {
	switch c {
	case CodecJPEG:
		return "jpeg"
	case CodecWebP:
		return "webp"
	default:
		return fmt.Sprintf("codec(%d)", byte(c))
	}
}

// ContentType is the MIME type a browser should use when displaying the frame.
func (c Codec) ContentType() string {
	switch c {
	case CodecJPEG:
		return "image/jpeg"
	case CodecWebP:
		return "image/webp"
	default:
		return "application/octet-stream"
	}
}

// CodecFromContentType maps a browser-reported MIME type back to a Codec.
func CodecFromContentType(t string) (Codec, error) {
	switch t {
	case "image/webp":
		return CodecWebP, nil
	case "image/jpeg", "image/jpg":
		return CodecJPEG, nil
	default:
		return 0, fmt.Errorf("payload: unsupported image type %q", t)
	}
}

// Errors describing why a frame cannot be encoded. Each maps to a silent server
// drop if it were left unchecked, which is why they exist at all.
var (
	ErrTooLarge   = errors.New("payload: exceeds Mumble's 1000 byte message limit")
	ErrTooMany    = errors.New("payload: needs more chunks than the format allows")
	ErrNoData     = errors.New("payload: frame carries no data")
	ErrBadDims    = errors.New("payload: frame has invalid dimensions")
	ErrBadCodec   = errors.New("payload: unknown codec")
	ErrChunkOrder = errors.New("payload: chunks are not a contiguous run")
	ErrChunkMeta  = errors.New("payload: chunks disagree about the frame they belong to")
	ErrTruncated  = errors.New("payload: input is shorter than the header")
	ErrVersion    = errors.New("payload: unsupported format version")
)

// Frame is one complete screen-share frame, before splitting.
type Frame struct {
	// Sequence increases per frame. Viewers discard anything older, which is what
	// makes "replace the pending frame" safe: a late frame is worse than none.
	Sequence uint16
	Width    uint16
	Height   uint16
	Codec    Codec
	Data     []byte
}

// Chunk is one message's worth of a frame.
type Chunk struct {
	// Frame describes the frame this chunk belongs to.
	Frame Frame
	// Chunk carries the position of this chunk within its frame.
	Chunk ChunkRef
}

// ChunkRef locates a chunk within a frame.
type ChunkRef struct {
	// Sequence identifies the frame.
	Sequence uint16
	// Index is this chunk's position, starting at zero.
	Index uint16
	// Count is the total number of chunks the frame is split into.
	Count uint8
}

// Marshal encodes a single chunk. It refuses anything the server would discard.
func Marshal(c Chunk) ([]byte, error) {
	if len(c.Frame.Data) == 0 {
		return nil, ErrNoData
	}
	if c.Frame.Width == 0 || c.Frame.Height == 0 {
		return nil, fmt.Errorf("%w: %dx%d", ErrBadDims, c.Frame.Width, c.Frame.Height)
	}
	if c.Frame.Width > MaxDimension || c.Frame.Height > MaxDimension {
		return nil, fmt.Errorf("%w: %dx%d exceeds the maximum of %d",
			ErrBadDims, c.Frame.Width, c.Frame.Height, MaxDimension)
	}
	if c.Frame.Codec != CodecJPEG && c.Frame.Codec != CodecWebP {
		return nil, fmt.Errorf("%w: %d", ErrBadCodec, byte(c.Frame.Codec))
	}
	if c.Chunk.Count == 0 || int(c.Chunk.Count) > MaxChunkCount {
		return nil, fmt.Errorf("%w: count %d", ErrTooMany, c.Chunk.Count)
	}
	if c.Chunk.Index >= uint16(c.Chunk.Count) {
		return nil, fmt.Errorf("payload: chunk index %d is out of range for count %d",
			c.Chunk.Index, c.Chunk.Count)
	}
	// The header is prepended, so the data bound is the ceiling minus the header.
	if len(c.Frame.Data) > MaxChunkData {
		return nil, fmt.Errorf("%w: %d bytes of data plus a %d byte header exceeds %d",
			ErrTooLarge, len(c.Frame.Data), HeaderLen, MaxData)
	}

	out := make([]byte, HeaderLen+len(c.Frame.Data))
	out[0] = version
	binary.BigEndian.PutUint16(out[1:3], c.Frame.Sequence)
	binary.BigEndian.PutUint16(out[3:5], c.Frame.Width)
	binary.BigEndian.PutUint16(out[5:7], c.Frame.Height)
	out[7] = byte(c.Frame.Codec)
	out[8] = c.Chunk.Count
	binary.BigEndian.PutUint16(out[9:11], c.Chunk.Index)
	copy(out[HeaderLen:], c.Frame.Data)
	return out, nil
}

// Unmarshal decodes a chunk. Every malformed input is an error, never a panic:
// these bytes arrive from the network.
func Unmarshal(b []byte) (Chunk, error) {
	if len(b) < HeaderLen {
		return Chunk{}, fmt.Errorf("%w: %d bytes", ErrTruncated, len(b))
	}
	if b[0] != version {
		return Chunk{}, fmt.Errorf("%w: %d, want %d", ErrVersion, b[0], version)
	}

	codec := Codec(b[7])
	if codec != CodecJPEG && codec != CodecWebP {
		return Chunk{}, fmt.Errorf("%w: %d", ErrBadCodec, byte(codec))
	}

	frame := Frame{
		Sequence: binary.BigEndian.Uint16(b[1:3]),
		Width:    binary.BigEndian.Uint16(b[3:5]),
		Height:   binary.BigEndian.Uint16(b[5:7]),
		Codec:    codec,
	}
	if frame.Width == 0 || frame.Height == 0 {
		return Chunk{}, fmt.Errorf("%w: %dx%d", ErrBadDims, frame.Width, frame.Height)
	}

	body := b[HeaderLen:]
	if len(body) == 0 {
		return Chunk{}, ErrNoData
	}
	// Copy rather than alias: callers read into a reused buffer.
	frame.Data = make([]byte, len(body))
	copy(frame.Data, body)

	ref := ChunkRef{
		Sequence: frame.Sequence,
		Index:    binary.BigEndian.Uint16(b[9:11]),
		Count:    b[8],
	}
	if ref.Count == 0 || ref.Index >= uint16(ref.Count) {
		return Chunk{}, fmt.Errorf("payload: chunk %d of %d is out of range", ref.Index, ref.Count)
	}

	return Chunk{Frame: frame, Chunk: ref}, nil
}

// Split divides a frame into chunks that each fit within limit bytes.
//
// It is the sender's entry point, and the reason the pacer counts messages: a
// 720p frame at quality 0.5 turns into six sends, not one.
func Split(f Frame, limit int) ([][]byte, error) {
	if limit <= HeaderLen {
		return nil, fmt.Errorf("payload: a %d byte limit leaves no room for a header", limit)
	}
	per := limit - HeaderLen

	total := (len(f.Data) + per - 1) / per
	if total == 0 {
		total = 1
	}
	if total > MaxChunkCount {
		return nil, fmt.Errorf("%w: %d chunks needed, %d allowed", ErrTooMany, total, MaxChunkCount)
	}

	ref := ChunkRef{Sequence: f.Sequence, Count: uint8(total)}
	out := make([][]byte, 0, total)
	for i := 0; i < total; i++ {
		start := i * per
		end := start + per
		if end > len(f.Data) {
			end = len(f.Data)
		}
		c := Chunk{
			Frame: Frame{
				Sequence: f.Sequence,
				Width:    f.Width,
				Height:   f.Height,
				Codec:    f.Codec,
				Data:     f.Data[start:end],
			},
			Chunk: ChunkRef{Sequence: ref.Sequence, Index: uint16(i), Count: ref.Count},
		}
		enc, err := Marshal(c)
		if err != nil {
			return nil, err
		}
		out = append(out, enc)
	}
	return out, nil
}

// Join reassembles a frame from its chunks.
//
// It is strict on purpose. Chunks arrive over an ordered TCP control channel, so a
// gap or a disagreement means a bug or a truncated frame, and silently returning a
// half-frame would show the user corruption that looks like a codec fault.
func Join(chunks [][]byte) (Frame, error) {
	if len(chunks) == 0 {
		return Frame{}, errors.New("payload: Join called with no chunks")
	}

	first, err := Unmarshal(chunks[0])
	if err != nil {
		return Frame{}, err
	}
	count := int(first.Chunk.Count)
	if count != len(chunks) {
		return Frame{}, fmt.Errorf("%w: header declares %d chunks, %d supplied",
			ErrChunkMeta, count, len(chunks))
	}

	var data []byte
	for i, raw := range chunks {
		c, err := Unmarshal(raw)
		if err != nil {
			return Frame{}, fmt.Errorf("chunk %d: %w", i, err)
		}
		if c.Chunk.Sequence != first.Chunk.Sequence {
			return Frame{}, fmt.Errorf("%w: chunk %d is frame %d, expected %d",
				ErrChunkMeta, i, c.Chunk.Sequence, first.Chunk.Sequence)
		}
		if c.Chunk.Index != uint16(i) {
			return Frame{}, fmt.Errorf("%w: expected chunk %d, got %d", ErrChunkOrder, i, c.Chunk.Index)
		}
		// Every chunk has to agree on the total, not just the first. Checking only
		// the first let a frame whose last chunk was rewritten to claim a
		// different count assemble silently.
		if c.Chunk.Count != first.Chunk.Count {
			return Frame{}, fmt.Errorf("%w: chunk %d declares %d chunks, expected %d",
				ErrChunkMeta, i, c.Chunk.Count, first.Chunk.Count)
		}
		if c.Frame.Width != first.Frame.Width || c.Frame.Height != first.Frame.Height {
			return Frame{}, fmt.Errorf("%w: chunk %d is %dx%d, expected %dx%d",
				ErrChunkMeta, i, c.Frame.Width, c.Frame.Height, first.Frame.Width, first.Frame.Height)
		}
		if c.Frame.Codec != first.Frame.Codec {
			return Frame{}, fmt.Errorf("%w: chunk %d is %s, expected %s",
				ErrChunkMeta, i, c.Frame.Codec, first.Frame.Codec)
		}
		data = append(data, c.Frame.Data...)
	}

	return Frame{
		Sequence: first.Frame.Sequence,
		Width:    first.Frame.Width,
		Height:   first.Frame.Height,
		Codec:    first.Frame.Codec,
		Data:     data,
	}, nil
}
