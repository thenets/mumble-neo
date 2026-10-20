// Package vp9 validates VP9 frames before the server relays them
// (docs/protocol.md section 9). It never decodes: it parses the superframe
// index and each frame's uncompressed header with a bounded bit reader and
// rejects anything that is not a well-formed profile 0, 8-bit 4:2:0 frame of
// the share's declared size. web/src/video/validate.ts is its TypeScript
// port; both must agree on every vector in testdata/.
//
// SKELETON: the API is final; the body below is a minimal placeholder that
// the validator lane replaces with the full rules.
package vp9

import (
	"errors"
	"regexp"
)

// Config is what a share declared in ScreenShareStart.
type Config struct {
	// Coded frame size; every keyframe must have exactly this size.
	Width, Height int
}

// Info describes a frame that passed validation.
type Info struct {
	// Keyframe: the first (or only) frame is a KEY_FRAME.
	Keyframe bool
	// Shown: some frame in it is displayed (show_frame or show_existing_frame).
	Shown bool
	// Frames is the number of frames (1 unless it is a superframe).
	Frames int
}

// ErrInvalid wraps every validation failure.
var ErrInvalid = errors.New("vp9: invalid frame")

var codecRe = regexp.MustCompile(`^vp09\.00\.[0-9]{2}\.08$`)

// CodecAllowed reports whether a WebCodecs codec string is one the server
// accepts: VP9 profile 0, any two-digit level, 8-bit (vp09.00.LL.08).
func CodecAllowed(codec string) bool { return codecRe.MatchString(codec) }

// ParseFrame validates one encoded frame (a single frame or a superframe)
// against cfg.
func ParseFrame(b []byte, cfg Config) (Info, error) {
	if len(b) == 0 {
		return Info{}, ErrInvalid
	}
	r := bitReader{b: b}
	if r.f(2) != 2 {
		return Info{}, ErrInvalid
	}
	lo, hi := r.f(1), r.f(1)
	if hi<<1|lo != 0 {
		return Info{}, ErrInvalid
	}
	if r.f(1) == 1 { // show_existing_frame
		r.f(3)
		return Info{Shown: true, Frames: 1}, r.err()
	}
	key := r.f(1) == 0
	shown := r.f(1) == 1
	r.f(1) // error_resilient_mode
	if key {
		if r.f(24) != 0x498342 {
			return Info{}, ErrInvalid
		}
		if r.f(3) == 7 { // color_space RGB needs profile 1
			return Info{}, ErrInvalid
		}
		r.f(1) // color_range
		w, h := int(r.f(16))+1, int(r.f(16))+1
		if w != cfg.Width || h != cfg.Height {
			return Info{}, ErrInvalid
		}
	}
	return Info{Keyframe: key, Shown: shown, Frames: 1}, r.err()
}

// bitReader reads big-endian bit fields; past the end it reads zeros and
// remembers the overrun.
type bitReader struct {
	b    []byte
	pos  int
	over bool
}

func (r *bitReader) f(n int) uint32 {
	var v uint32
	for range n {
		if r.pos >= len(r.b)*8 {
			r.over = true
			v <<= 1
			continue
		}
		v = v<<1 | uint32(r.b[r.pos/8]>>(7-r.pos%8)&1)
		r.pos++
	}
	return v
}

func (r *bitReader) err() error {
	if r.over {
		return ErrInvalid
	}
	return nil
}

// Errors for the per-stream GOP rules.
var (
	// ErrNotKeyframe: the first frame of a GOP stream is not a keyframe
	// marked K.
	ErrNotKeyframe = errors.New("vp9: GOP does not start with a keyframe")
	// ErrUnexpectedKeyframe: a later frame on the stream is marked K or is a
	// keyframe; a new keyframe needs a new stream.
	ErrUnexpectedKeyframe = errors.New("vp9: keyframe inside a GOP")
)

// GOP enforces the rules of one video stream (one GOP). The zero value is
// ready; use one per stream.
type GOP struct{ frames int }

// Check validates the next frame on the stream. markedKey is the frame's K
// flag; it must agree with the frame itself.
func (g *GOP) Check(markedKey bool, b []byte, cfg Config) (Info, error) {
	info, err := ParseFrame(b, cfg)
	if err != nil {
		return Info{}, err
	}
	if g.frames == 0 {
		if !markedKey || !info.Keyframe {
			return Info{}, ErrNotKeyframe
		}
	} else if markedKey || info.Keyframe {
		return Info{}, ErrUnexpectedKeyframe
	}
	g.frames++
	return info, nil
}
