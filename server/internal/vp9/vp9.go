// Package vp9 validates VP9 frames before the server relays them
// (docs/protocol.md section 9). It never decodes: it parses the superframe
// index and each frame's uncompressed header with a bounded bit reader and
// rejects anything that is not a well-formed profile 0, 8-bit 4:2:0 frame of
// the declared size of the stream's layer. web/src/video/validate.ts is its
// TypeScript port; both must agree on every vector in testdata/.
//
// The parser is stateless: it does not track the decoder's reference slots.
// It relies on every frame of a layer having the declared size, which holds
// for the decoder because every keyframe, intra-only frame and explicitly
// sized inter frame is checked against it; an inter frame that takes its
// size from a reference therefore gets the declared size too.
package vp9

import (
	"errors"
	"regexp"
)

// Config is what a share declared for one layer (ScreenShareStart.layers).
type Config struct {
	// Coded frame size of the layer; every keyframe must have exactly this
	// size.
	Width, Height int
	// TemporalLayers is the share's temporal layer count: a frame's T flag
	// must be below it (0 and 1 both mean none: T must be 0). ParseFrame
	// ignores it; GOP.Check enforces it.
	TemporalLayers int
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

// invalid is a validation failure with its reason; it unwraps to ErrInvalid.
// The reasons are package-level values, so rejecting a frame never allocates.
type invalid string

func (e invalid) Error() string { return "vp9: invalid frame: " + string(e) }
func (e invalid) Unwrap() error { return ErrInvalid }

// Reasons ParseFrame gives (all wrap ErrInvalid).
var (
	errEmpty         error = invalid("empty")
	errTruncated     error = invalid("header runs past the end of the frame")
	errMarker        error = invalid("frame_marker is not 2")
	errProfile       error = invalid("profile is not 0")
	errExistingExtra error = invalid("show_existing_frame frame is longer than its header byte")
	errSyncCode      error = invalid("bad frame sync code")
	errColorSpace    error = invalid("color_space RGB or reserved")
	errFrameSize     error = invalid("frame size differs from the declared size")
	errDeclared      error = invalid("declared size out of range")
	errRenderSize    error = invalid("render size larger than the frame")
	errTrailingBits  error = invalid("non-zero trailing bits")
	errHeaderSize0   error = invalid("header_size_in_bytes is 0")
	errHeaderSize    error = invalid("compressed header leaves no tile data")
	errIndex         error = invalid("bad superframe index")
	errIndexSizes    error = invalid("superframe sizes do not add up")
	errNested        error = invalid("superframe inside a superframe")
	errKeyNotFirst   error = invalid("keyframe after the first frame of a superframe")
	errShownTwice    error = invalid("more than one shown frame in a superframe")
)

// MaxSuperframeFrames is the most frames a superframe index can list.
const MaxSuperframeFrames = 8

// maxDim is the largest frame dimension VP9 can code (16-bit minus-1 fields).
const maxDim = 1 << 16

var codecRe = regexp.MustCompile(`^vp09\.00\.[0-9]{2}\.08$`)

// CodecAllowed reports whether a WebCodecs codec string is one the server
// accepts: VP9 profile 0, any two-digit level, 8-bit (vp09.00.LL.08).
func CodecAllowed(codec string) bool { return codecRe.MatchString(codec) }

// isMarker reports whether a byte looks like a superframe marker
// (0b110mmsss, VP9 spec Annex B).
func isMarker(c byte) bool { return c&0xe0 == 0xc0 }

// ParseFrame validates one encoded frame (a single frame or a superframe)
// against cfg.
//
// A packet whose last byte looks like a superframe marker is a superframe:
// its index must be well formed, list 1..8 non-empty frames whose sizes add
// up exactly to the bytes before the index, and every frame is validated on
// its own. Only the first may be a keyframe and at most one may be shown.
// libvpx's encoder never ends a frame with a marker-like byte (it pads the
// boolean coder's output), so a frame inside a superframe that does is
// rejected as nesting.
func ParseFrame(b []byte, cfg Config) (Info, error) {
	if len(b) == 0 {
		return Info{}, errEmpty
	}
	if cfg.Width < 1 || cfg.Width > maxDim || cfg.Height < 1 || cfg.Height > maxDim {
		return Info{}, errDeclared
	}
	last := b[len(b)-1]
	if !isMarker(last) {
		h, err := parseHeader(b, cfg)
		if err != nil {
			return Info{}, err
		}
		return Info{Keyframe: h.key, Shown: h.shown, Frames: 1}, nil
	}

	frames := int(last&7) + 1
	bytesPerSize := int(last>>3&3) + 1
	indexLen := 2 + bytesPerSize*frames
	if indexLen > len(b) || b[len(b)-indexLen] != last {
		return Info{}, errIndex
	}
	data := b[:len(b)-indexLen]
	sizes := b[len(b)-indexLen+1 : len(b)-1]
	info := Info{Frames: frames}
	off := 0
	for i := range frames {
		var size uint64
		for j := range bytesPerSize {
			size |= uint64(sizes[i*bytesPerSize+j]) << (8 * j)
		}
		if size == 0 || size > uint64(len(data)-off) {
			return Info{}, errIndexSizes
		}
		sub := data[off : off+int(size)]
		off += int(size)
		if isMarker(sub[len(sub)-1]) {
			return Info{}, errNested
		}
		h, err := parseHeader(sub, cfg)
		if err != nil {
			return Info{}, err
		}
		if i == 0 {
			info.Keyframe = h.key
		} else if h.key {
			return Info{}, errKeyNotFirst
		}
		if h.shown {
			if info.Shown {
				return Info{}, errShownTwice
			}
			info.Shown = true
		}
	}
	if off != len(data) {
		return Info{}, errIndexSizes
	}
	return info, nil
}

// Errors for the per-stream GOP rules.
var (
	// ErrNotKeyframe: the first frame of a GOP stream is not a keyframe
	// marked K.
	ErrNotKeyframe = errors.New("vp9: GOP does not start with a keyframe")
	// ErrUnexpectedKeyframe: a later frame on the stream is marked K or is a
	// keyframe; a new keyframe needs a new stream.
	ErrUnexpectedKeyframe = errors.New("vp9: keyframe inside a GOP")
	// ErrTemporalLayer: the frame's T flag is not below the share's
	// temporal layer count, or is not 0 on a keyframe.
	ErrTemporalLayer = errors.New("vp9: temporal layer id out of range")
)

// GOP enforces the rules of one video stream (one GOP of one layer). The
// zero value is ready; use one per stream. Once a frame fails, the stream is
// dead: every later Check returns that first error again.
type GOP struct {
	frames int
	err    error
}

// Check validates the next frame on the stream. markedKey is the frame's K
// flag, which must agree with the frame itself; temporal is its T flag,
// which must be below cfg.TemporalLayers (0 when that is 0 or 1) and 0 on
// the keyframe. The checks run in this order, the first failure being the
// one reported: the frame itself (ErrInvalid), the K rules (ErrNotKeyframe,
// ErrUnexpectedKeyframe), then T (ErrTemporalLayer).
func (g *GOP) Check(markedKey bool, temporal uint8, b []byte, cfg Config) (Info, error) {
	if g.err != nil {
		return Info{}, g.err
	}
	info, err := ParseFrame(b, cfg)
	switch {
	case err != nil:
	case g.frames == 0 && (!markedKey || !info.Keyframe):
		err = ErrNotKeyframe
	case g.frames > 0 && (markedKey || info.Keyframe):
		err = ErrUnexpectedKeyframe
	case int(temporal) >= max(cfg.TemporalLayers, 1) || (g.frames == 0 && temporal != 0):
		err = ErrTemporalLayer
	}
	if err != nil {
		g.err = err
		return Info{}, err
	}
	g.frames++
	return info, nil
}
