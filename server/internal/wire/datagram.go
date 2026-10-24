package wire

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
)

// Datagram layouts (all multi-byte integers big endian):
//
//	header byte:   type<<4 | flags
//	c->s voice:    [hdr][target u8][seq u16][sealed pos 28 if P][body...]
//	s->c voice:    [hdr][context u8][uvarint sender][seq u16][sealed pos 28 if P][body...]
//	ping (both):   [0x10][client_time_us u64]   (server echoes it unchanged)
//	c->s share:    [0x20|flags][seq u16][body...]
//	s->c share:    [0x20|flags][uvarint sender][seq u16][body...]
//
// The body runs to the end of the datagram. It is the end-to-end encrypted
// audio of docs/e2ee.md (key id, counter, AES-GCM ciphertext of the Opus
// packet): the server relays it without being able to read it, and the
// sealed position likewise. A terminator datagram (flag T) ends a talk
// spurt; its body still carries an (empty) ciphertext.

// Datagram types (high nibble of the header byte).
const (
	TypeVoice      uint8 = 0
	TypePing       uint8 = 1
	TypeShareAudio uint8 = 2
)

// Header flags (low nibble). Bits 0x4 and 0x8 are reserved and must be zero.
const (
	// FlagTerminator marks the last frame of a talk spurt.
	FlagTerminator uint8 = 0x1
	// FlagPosition says a 12-byte position follows the sequence number.
	FlagPosition uint8 = 0x2

	flagsKnown = FlagTerminator | FlagPosition
)

// Voice targets in a c->s datagram.
const (
	// TargetNormal speaks to the current channel (+ links + listeners).
	TargetNormal uint8 = 0
	// TargetFirstVoiceTarget..TargetLastVoiceTarget select a VoiceTargetSet id.
	TargetFirstVoiceTarget uint8 = 1
	TargetLastVoiceTarget  uint8 = 30
	// TargetLoopback echoes the audio back to the sender only.
	TargetLoopback uint8 = 31
)

// Voice contexts in an s->c datagram: why the recipient hears it.
const (
	ContextNormal   uint8 = 0
	ContextShout    uint8 = 1
	ContextWhisper  uint8 = 2
	ContextListen   uint8 = 3
	ContextLoopback uint8 = 31
)

const (
	// MaxVoiceDatagram is the largest voice datagram either side sends as a
	// QUIC datagram. Larger frames go on the voice fallback stream.
	MaxVoiceDatagram = 1000
	// MaxVoiceBody is the largest voice body accepted at all (datagram or
	// fallback stream). Anything larger is malformed.
	MaxVoiceBody = 4096
	// PingSize is the exact length of a ping datagram.
	PingSize = 9
	// PositionSize is the size of a sealed position (three float32
	// encrypted, plus the AES-GCM tag; docs/e2ee.md section 3.1).
	PositionSize = 28
)

// Errors returned by the parsers.
var (
	ErrShortDatagram    = errors.New("wire: datagram too short")
	ErrDatagramTooLarge = errors.New("wire: datagram too large")
	ErrDatagramType     = errors.New("wire: unexpected datagram type")
	ErrReservedFlags    = errors.New("wire: reserved datagram flags set")
	ErrBadTarget        = errors.New("wire: voice target out of range")
	ErrBadSender        = errors.New("wire: malformed sender varint")
)

// Position is a sealed positional-audio coordinate: opaque to the server,
// which only forwards it (or drops it between different plugin contexts).
type Position [PositionSize]byte

// DatagramType returns the type nibble of a datagram.
func DatagramType(b []byte) (uint8, error) {
	if len(b) == 0 {
		return 0, ErrShortDatagram
	}
	return b[0] >> 4, nil
}

// ClientVoice is a parsed c->s voice datagram.
type ClientVoice struct {
	Target     uint8
	Seq        uint16
	Terminator bool
	HasPos     bool
	Pos        Position
	// Body (the encrypted audio) aliases the parsed buffer.
	Body []byte
}

// ServerVoice is a parsed s->c voice datagram.
type ServerVoice struct {
	Context    uint8
	Sender     uint32
	Seq        uint16
	Terminator bool
	HasPos     bool
	Pos        Position
	// Body (the encrypted audio) aliases the parsed buffer.
	Body []byte
}

func voiceFlags(b []byte) (uint8, error) {
	if len(b) == 0 {
		return 0, ErrShortDatagram
	}
	if len(b) > MaxVoiceBody {
		return 0, ErrDatagramTooLarge
	}
	if b[0]>>4 != TypeVoice {
		return 0, ErrDatagramType
	}
	f := b[0] & 0x0f
	if f&^flagsKnown != 0 {
		return 0, ErrReservedFlags
	}
	return f, nil
}

func hdr(terminator, hasPos bool) byte {
	h := TypeVoice << 4
	if terminator {
		h |= FlagTerminator
	}
	if hasPos {
		h |= FlagPosition
	}
	return h
}

func readPos(b []byte) (p Position) {
	copy(p[:], b)
	return p
}

func appendPos(dst []byte, p Position) []byte {
	return append(dst, p[:]...)
}

// ParseClientVoice parses a c->s voice datagram (or fallback stream body).
func ParseClientVoice(b []byte) (ClientVoice, error) {
	f, err := voiceFlags(b)
	if err != nil {
		return ClientVoice{}, err
	}
	if len(b) < 4 {
		return ClientVoice{}, ErrShortDatagram
	}
	v := ClientVoice{
		Target:     b[1],
		Seq:        binary.BigEndian.Uint16(b[2:4]),
		Terminator: f&FlagTerminator != 0,
		HasPos:     f&FlagPosition != 0,
	}
	if v.Target > TargetLoopback {
		return ClientVoice{}, ErrBadTarget
	}
	rest := b[4:]
	if v.HasPos {
		if len(rest) < PositionSize {
			return ClientVoice{}, ErrShortDatagram
		}
		v.Pos = readPos(rest)
		rest = rest[PositionSize:]
	}
	v.Body = rest
	return v, nil
}

// AppendTo encodes v after dst.
func (v *ClientVoice) AppendTo(dst []byte) []byte {
	dst = append(dst, hdr(v.Terminator, v.HasPos), v.Target)
	dst = binary.BigEndian.AppendUint16(dst, v.Seq)
	if v.HasPos {
		dst = appendPos(dst, v.Pos)
	}
	return append(dst, v.Body...)
}

// ParseServerVoice parses an s->c voice datagram (or fallback stream body).
func ParseServerVoice(b []byte) (ServerVoice, error) {
	f, err := voiceFlags(b)
	if err != nil {
		return ServerVoice{}, err
	}
	if len(b) < 2 {
		return ServerVoice{}, ErrShortDatagram
	}
	v := ServerVoice{
		Context:    b[1],
		Terminator: f&FlagTerminator != 0,
		HasPos:     f&FlagPosition != 0,
	}
	sender, n := binary.Uvarint(b[2:])
	if n <= 0 || sender > math.MaxUint32 {
		if n == 0 {
			return ServerVoice{}, ErrShortDatagram
		}
		return ServerVoice{}, ErrBadSender
	}
	v.Sender = uint32(sender)
	rest := b[2+n:]
	if len(rest) < 2 {
		return ServerVoice{}, ErrShortDatagram
	}
	v.Seq = binary.BigEndian.Uint16(rest)
	rest = rest[2:]
	if v.HasPos {
		if len(rest) < PositionSize {
			return ServerVoice{}, ErrShortDatagram
		}
		v.Pos = readPos(rest)
		rest = rest[PositionSize:]
	}
	v.Body = rest
	return v, nil
}

// AppendTo encodes v after dst.
func (v *ServerVoice) AppendTo(dst []byte) []byte {
	dst = append(dst, hdr(v.Terminator, v.HasPos), v.Context)
	dst = binary.AppendUvarint(dst, uint64(v.Sender))
	dst = binary.BigEndian.AppendUint16(dst, v.Seq)
	if v.HasPos {
		dst = appendPos(dst, v.Pos)
	}
	return append(dst, v.Body...)
}

// AppendRelay is the router's hot-path re-header: it turns a parsed c->s
// frame into the s->c datagram a recipient gets, without copying through a
// ServerVoice. keepPos drops the position when the recipient does not share
// the sender's plugin context.
func AppendRelay(dst []byte, in *ClientVoice, context uint8, sender uint32, keepPos bool) []byte {
	hasPos := in.HasPos && keepPos
	dst = append(dst, hdr(in.Terminator, hasPos), context)
	dst = binary.AppendUvarint(dst, uint64(sender))
	dst = binary.BigEndian.AppendUint16(dst, in.Seq)
	if hasPos {
		dst = appendPos(dst, in.Pos)
	}
	return append(dst, in.Body...)
}

// ParsePing returns the client timestamp of a ping datagram.
func ParsePing(b []byte) (uint64, error) {
	if len(b) < PingSize {
		return 0, ErrShortDatagram
	}
	if len(b) > PingSize {
		return 0, ErrDatagramTooLarge
	}
	if b[0] != TypePing<<4 {
		if b[0]>>4 != TypePing {
			return 0, ErrDatagramType
		}
		return 0, ErrReservedFlags
	}
	return binary.BigEndian.Uint64(b[1:]), nil
}

// AppendPing encodes a ping datagram.
func AppendPing(dst []byte, clientTimeUs uint64) []byte {
	dst = append(dst, TypePing<<4)
	return binary.BigEndian.AppendUint64(dst, clientTimeUs)
}

// AppendVoiceStreamBody appends uvarint(len(body)) || body, the framing of
// the voice fallback streams (kinds 0x03 / 0x13).
func AppendVoiceStreamBody(dst, body []byte) []byte {
	dst = binary.AppendUvarint(dst, uint64(len(body)))
	return append(dst, body...)
}

// VoiceStreamReader is what ReadVoiceStreamBody reads from (a *bufio.Reader
// or *Reader works).
type VoiceStreamReader interface {
	io.Reader
	io.ByteReader
}

// ReadVoiceStreamBody reads one body from a voice fallback stream into buf
// (grown if needed) and returns it. Bodies larger than MaxVoiceBody are an
// error.
func ReadVoiceStreamBody(r VoiceStreamReader, buf []byte) ([]byte, error) {
	n, err := binary.ReadUvarint(r)
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, ErrShortDatagram
	}
	if n > MaxVoiceBody {
		return nil, ErrDatagramTooLarge
	}
	if uint64(cap(buf)) < n {
		buf = make([]byte, n)
	}
	buf = buf[:n]
	if _, err := io.ReadFull(r, buf); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return buf, nil
}
