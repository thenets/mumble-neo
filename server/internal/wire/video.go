package wire

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
)

// Screen sharing streams and datagrams (docs/protocol.md section 9):
//
//	0x04 header: [0x04][share_id u32][gop u32]
//	0x14 header: [0x14][uvarint sender session][share_id u32][gop u32]
//	frame:       [uvarint n][flags u8][ts_us u32][vp9 n bytes]
//
// The kind byte is read and written by the stream layer; the helpers here
// start after it.

// CapScreenShare is the Hello.capabilities string of a client that speaks
// screen sharing (stream kinds 0x04/0x14, datagram type 2, ScreenShare*).
const CapScreenShare = "screen-share-v1"

// MaxVideoUpStreams is how many 0x04 streams a session may have open at
// once (the finishing GOP and the next); more are reset.
const MaxVideoUpStreams = 2

// VideoFlagKeyframe (K) marks the keyframe that starts a GOP. Other flag
// bits are reserved and must be zero.
const VideoFlagKeyframe uint8 = 0x01

// VideoUpHeaderSize and VideoFrameHeaderMax are encoded sizes: the 0x04
// header after the kind byte, and the longest frame header (5-byte uvarint,
// flags, ts).
const (
	VideoUpHeaderSize   = 8
	VideoFrameHeaderMax = 5 + 1 + 4
)

// Video stream reset codes (WebTransport stream error codes).
const (
	// VideoResetInvalid: invalid frame or header.
	VideoResetInvalid uint32 = 0x10
	// VideoResetSuperseded: a newer GOP started while this viewer was behind
	// (also: the sharer abandoned the GOP).
	VideoResetSuperseded uint32 = 0x11
	// VideoResetCongestion: the viewer's queue overflowed; wait for the next
	// keyframe.
	VideoResetCongestion uint32 = 0x12
	// VideoResetEnded: the share ended, or the stream is not for a live
	// share / a watched share.
	VideoResetEnded uint32 = 0x13
	// VideoResetBandwidth: the share went over max_bitrate.
	VideoResetBandwidth uint32 = 0x14
)

// Video framing errors.
var (
	// ErrVideoFrameSize: a frame's length is 0 or over the caller's limit.
	ErrVideoFrameSize = errors.New("wire: video frame size out of range")
	// ErrVideoFlags: reserved frame flag bits are set.
	ErrVideoFlags = errors.New("wire: reserved video frame flags set")
)

// VideoHeader is the part of a video stream header after the kind byte.
// Sender is only on 0x14 streams.
type VideoHeader struct {
	Sender  uint32
	ShareID uint32
	GOP     uint32
}

// AppendVideoUpHeader encodes a 0x04 header (without the kind byte).
func AppendVideoUpHeader(dst []byte, h VideoHeader) []byte {
	dst = binary.BigEndian.AppendUint32(dst, h.ShareID)
	return binary.BigEndian.AppendUint32(dst, h.GOP)
}

// ReadVideoUpHeader reads a 0x04 header (after the kind byte).
func ReadVideoUpHeader(r io.Reader) (VideoHeader, error) {
	var b [VideoUpHeaderSize]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		return VideoHeader{}, err
	}
	return VideoHeader{ShareID: binary.BigEndian.Uint32(b[0:]), GOP: binary.BigEndian.Uint32(b[4:])}, nil
}

// AppendVideoDownHeader encodes a 0x14 header (without the kind byte).
func AppendVideoDownHeader(dst []byte, h VideoHeader) []byte {
	dst = binary.AppendUvarint(dst, uint64(h.Sender))
	return AppendVideoUpHeader(dst, h)
}

// ReadVideoDownHeader reads a 0x14 header (after the kind byte).
func ReadVideoDownHeader(r VoiceStreamReader) (VideoHeader, error) {
	sender, err := binary.ReadUvarint(r)
	if err != nil {
		return VideoHeader{}, err
	}
	if sender > math.MaxUint32 {
		return VideoHeader{}, ErrBadSender
	}
	h, err := ReadVideoUpHeader(r)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	h.Sender = uint32(sender)
	return h, err
}

// VideoFrame is one frame on a video stream.
type VideoFrame struct {
	Keyframe bool
	// TS is the frame's time in microseconds since the GOP's keyframe.
	TS uint32
	// Data is the VP9 frame (aliases the reader's buffer when read).
	Data []byte
}

// AppendVideoFrameHeader encodes the header of a frame of n VP9 bytes; the
// bytes follow it.
func AppendVideoFrameHeader(dst []byte, n int, keyframe bool, ts uint32) []byte {
	dst = binary.AppendUvarint(dst, uint64(n))
	var flags uint8
	if keyframe {
		flags = VideoFlagKeyframe
	}
	dst = append(dst, flags)
	return binary.BigEndian.AppendUint32(dst, ts)
}

// AppendVideoFrame encodes a whole frame.
func AppendVideoFrame(dst []byte, f VideoFrame) []byte {
	dst = AppendVideoFrameHeader(dst, len(f.Data), f.Keyframe, f.TS)
	return append(dst, f.Data...)
}

// ReadVideoFrame reads one frame into buf (grown if needed). A frame of 0 or
// more than max bytes is ErrVideoFrameSize, checked before the body is read;
// reserved flags are ErrVideoFlags. io.EOF means the stream ended cleanly
// between frames; a stream ending inside a frame is io.ErrUnexpectedEOF.
func ReadVideoFrame(r VoiceStreamReader, buf []byte, max int) (VideoFrame, error) {
	n, err := binary.ReadUvarint(r)
	if err != nil {
		return VideoFrame{}, err
	}
	if n == 0 || n > uint64(max) {
		return VideoFrame{}, ErrVideoFrameSize
	}
	var hb [5]byte
	if _, err := io.ReadFull(r, hb[:]); err != nil {
		return VideoFrame{}, unexpected(err)
	}
	if hb[0]&^VideoFlagKeyframe != 0 {
		return VideoFrame{}, ErrVideoFlags
	}
	if uint64(cap(buf)) < n {
		buf = make([]byte, n)
	}
	buf = buf[:n]
	if _, err := io.ReadFull(r, buf); err != nil {
		return VideoFrame{}, unexpected(err)
	}
	return VideoFrame{Keyframe: hb[0]&VideoFlagKeyframe != 0, TS: binary.BigEndian.Uint32(hb[1:]), Data: buf}, nil
}

func unexpected(err error) error {
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

// ShareAudio is a parsed share audio datagram (type 2). Sender is only on
// s->c bodies.
type ShareAudio struct {
	Sender     uint32
	Seq        uint16
	Terminator bool
	// Body (the end-to-end encrypted audio, docs/e2ee.md) aliases the
	// parsed buffer.
	Body []byte
}

func shareAudioHeader(b []byte) (bool, error) {
	if len(b) == 0 {
		return false, ErrShortDatagram
	}
	if len(b) > MaxVoiceBody {
		return false, ErrDatagramTooLarge
	}
	if b[0]>>4 != TypeShareAudio {
		return false, ErrDatagramType
	}
	if b[0]&0x0f&^FlagTerminator != 0 {
		return false, ErrReservedFlags
	}
	return b[0]&FlagTerminator != 0, nil
}

func shareAudioHdr(terminator bool) byte {
	h := TypeShareAudio << 4
	if terminator {
		h |= FlagTerminator
	}
	return h
}

// ParseClientShareAudio parses a c->s share audio datagram (or a fallback
// stream body of type 2).
func ParseClientShareAudio(b []byte) (ShareAudio, error) {
	term, err := shareAudioHeader(b)
	if err != nil {
		return ShareAudio{}, err
	}
	if len(b) < 3 {
		return ShareAudio{}, ErrShortDatagram
	}
	return ShareAudio{Seq: binary.BigEndian.Uint16(b[1:3]), Terminator: term, Body: b[3:]}, nil
}

// AppendClient encodes s as a c->s body after dst.
func (s *ShareAudio) AppendClient(dst []byte) []byte {
	dst = append(dst, shareAudioHdr(s.Terminator))
	dst = binary.BigEndian.AppendUint16(dst, s.Seq)
	return append(dst, s.Body...)
}

// ParseServerShareAudio parses an s->c share audio datagram (or fallback
// stream body of type 2).
func ParseServerShareAudio(b []byte) (ShareAudio, error) {
	term, err := shareAudioHeader(b)
	if err != nil {
		return ShareAudio{}, err
	}
	sender, n := binary.Uvarint(b[1:])
	if n <= 0 || sender > math.MaxUint32 {
		if n == 0 {
			return ShareAudio{}, ErrShortDatagram
		}
		return ShareAudio{}, ErrBadSender
	}
	rest := b[1+n:]
	if len(rest) < 2 {
		return ShareAudio{}, ErrShortDatagram
	}
	return ShareAudio{Sender: uint32(sender), Seq: binary.BigEndian.Uint16(rest), Terminator: term, Body: rest[2:]}, nil
}

// AppendServer encodes s as an s->c body (with s.Sender) after dst.
func (s *ShareAudio) AppendServer(dst []byte) []byte {
	dst = append(dst, shareAudioHdr(s.Terminator))
	dst = binary.AppendUvarint(dst, uint64(s.Sender))
	dst = binary.BigEndian.AppendUint16(dst, s.Seq)
	return append(dst, s.Body...)
}
