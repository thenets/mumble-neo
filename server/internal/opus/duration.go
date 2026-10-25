package opus

import (
	"errors"
	"time"
)

// Errors returned by Duration.
var (
	// ErrEmpty: a zero-length packet has no table of contents.
	ErrEmpty = errors.New("opus: empty packet")
	// ErrMalformed: the table of contents (or the frame count byte after it)
	// violates RFC 6716 section 3.2.
	ErrMalformed = errors.New("opus: malformed packet")
)

// MaxPacketDuration is the longest packet RFC 6716 allows (section 3.2.5).
const MaxPacketDuration = 120 * time.Millisecond

// MaxPacketBytes is the largest Opus packet the voice protocol carries: one
// 20 ms packet, at most RFC 6716's 1275-byte frame limit (section 3.2.1),
// TOC byte included. Real encoders stay far below it (510 kbit/s).
const MaxPacketBytes = 1275

// FrameDuration is the duration of each frame in a packet whose table of
// contents byte is toc (RFC 6716 table 2): 2.5 ms up to 60 ms.
func FrameDuration(toc byte) time.Duration {
	return time.Duration(frameTenths[toc>>3]) * 100 * time.Microsecond
}

// Duration is the exact audio duration of an Opus packet, read from its table
// of contents (RFC 6716 section 3.1) without decoding anything.
//
// Unlike FrameUnits, which is forgiving because a position counter must always
// move, Duration is strict: it is what the voice router uses to refuse frames
// it would not forward. It checks only what the header can tell -- the frame
// count framing (code 1 needs an even body, code 2 a length byte, code 3 a
// non-zero count) and the 120 ms ceiling -- not the frames themselves.
func Duration(packet []byte) (time.Duration, error) {
	if len(packet) == 0 {
		return 0, ErrEmpty
	}
	toc := packet[0]
	per := FrameDuration(toc)

	var frames int
	switch toc & 0x3 {
	case 0:
		frames = 1
	case 1:
		// Two frames of equal size: the remaining bytes must split evenly (R3).
		if (len(packet)-1)%2 != 0 {
			return 0, ErrMalformed
		}
		frames = 2
	case 2:
		// Two frames, the first one's length coded after the TOC (R4).
		if len(packet) < 2 {
			return 0, ErrMalformed
		}
		frames = 2
	default:
		// Arbitrary count in the low six bits of the next byte (R5, R6).
		if len(packet) < 2 {
			return 0, ErrMalformed
		}
		frames = int(packet[1] & 0x3F)
		if frames == 0 {
			return 0, ErrMalformed
		}
	}
	d := time.Duration(frames) * per
	if d > MaxPacketDuration {
		return 0, ErrMalformed
	}
	return d, nil
}
