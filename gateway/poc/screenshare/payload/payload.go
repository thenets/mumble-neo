// Package payload is the wire format for one screen-share frame.
//
// This is deliberately not the official Mumble screen-share framing. That plugin's
// source is no longer available, so there is nothing authoritative to copy, and
// interop with desktop clients is a separate decision this PoC deliberately does
// not make. What matters here is that the format fits inside Mumble's limits and
// that it is small enough to test exhaustively.
//
// # Format
//
//	byte 0      format version
//	bytes 1-2  sequence, big endian
//	bytes 3-4  width, big endian
//	bytes 5-6  height, big endian
//	bytes 7-    JPEG data
//
// # The ceiling
//
// MumbleProto.PluginDataTransmission.data is capped at MAX_DATA_LENGTH, which is
// 1000 and is a compile-time constant in murmur (src/MumbleConstants.h). The
// server drops an over-sized payload without comment, so the sender must never
// produce one. That single number is the whole reason this format is a bare
// header plus one self-contained JPEG, with no chunking: at ~1000 bytes there is
// no room to split a frame and reassemble it.
package payload

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// MaxData is Mumble's hard cap on PluginDataTransmission.data, read from
	// src/MumbleConstants.h in mumble-voip/mumble v1.5.901. Not configurable on
	// any server.
	MaxData = 1000

	// version is this package's format revision. Decoding anything else fails
	// loudly rather than guessing at a layout.
	version = 1

	// HeaderLen is the size of the fixed prefix: version, sequence, width,
	// height.
	HeaderLen = 7

	// MaxJPEGBytes is the largest JPEG that still leaves room for the header
	// inside MaxData.
	MaxJPEGBytes = MaxData - HeaderLen

	// MaxDimension is the largest width or height we accept. Large enough for
	// any plausible screen, small enough that the uint16 fields cannot overflow.
	MaxDimension = 16384
)

// ErrTooLarge means the frame would exceed Mumble's per-message ceiling.
var ErrTooLarge = errors.New("payload: frame exceeds the 1000 byte Mumble limit")

// Frame is one encoded screen-share frame.
type Frame struct {
	// Sequence increases monotonically. Viewers drop anything older, which is
	// what makes "replace the pending frame" a safe policy: a late frame is
	// worse than no frame.
	Sequence uint16
	Width    uint16
	Height   uint16
	// JPEG is a complete, standalone JPEG. It is never a fragment, so a viewer
	// can join mid-share and render the very next frame it receives.
	JPEG []byte
}

// Marshal encodes a frame, refusing anything Mumble's server would drop.
func Marshal(f Frame) ([]byte, error) {
	if len(f.JPEG) == 0 {
		return nil, errors.New("payload: frame carries no JPEG data")
	}
	if f.Width == 0 || f.Height == 0 {
		return nil, fmt.Errorf("payload: frame has zero dimensions %dx%d", f.Width, f.Height)
	}
	if f.Width > MaxDimension || f.Height > MaxDimension {
		return nil, fmt.Errorf("payload: dimensions %dx%d exceed the maximum of %d", f.Width, f.Height, MaxDimension)
	}
	if len(f.JPEG) > MaxJPEGBytes {
		return nil, fmt.Errorf("%w: %d JPEG bytes leaves room for only %d",
			ErrTooLarge, len(f.JPEG), MaxJPEGBytes)
	}

	out := make([]byte, HeaderLen+len(f.JPEG))
	out[0] = version
	binary.BigEndian.PutUint16(out[1:3], f.Sequence)
	binary.BigEndian.PutUint16(out[3:5], f.Width)
	binary.BigEndian.PutUint16(out[5:7], f.Height)
	copy(out[HeaderLen:], f.JPEG)
	return out, nil
}

// Unmarshal decodes a frame. Every malformed input is an error, never a panic:
// these bytes arrive from the network.
func Unmarshal(b []byte) (Frame, error) {
	if len(b) < HeaderLen {
		return Frame{}, fmt.Errorf("payload: %d bytes is shorter than the %d byte header", len(b), HeaderLen)
	}
	if b[0] != version {
		return Frame{}, fmt.Errorf("payload: unsupported format version %d, want %d", b[0], version)
	}

	width := binary.BigEndian.Uint16(b[3:5])
	height := binary.BigEndian.Uint16(b[5:7])
	if width == 0 || height == 0 {
		return Frame{}, fmt.Errorf("payload: frame declares zero dimensions %dx%d", width, height)
	}
	if width > MaxDimension || height > MaxDimension {
		return Frame{}, fmt.Errorf("payload: dimensions %dx%d exceed the maximum of %d", width, height, MaxDimension)
	}

	body := b[HeaderLen:]
	if len(body) == 0 {
		return Frame{}, errors.New("payload: frame carries no JPEG data")
	}

	// Copy rather than alias: callers read into a reused buffer, and handing
	// back a slice of it would let one frame mutate another.
	jpeg := make([]byte, len(body))
	copy(jpeg, body)

	return Frame{
		Sequence: binary.BigEndian.Uint16(b[1:3]),
		Width:    width,
		Height:   height,
		JPEG:     jpeg,
	}, nil
}
