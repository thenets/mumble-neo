// Package relaymux is the relay fallback's session layer: WebTransport's
// streams, datagrams and session close multiplexed over one WebSocket, for
// clients that cannot reach the server over QUIC (UDP blocked, a TCP-only
// reverse proxy, a browser without WebTransport). docs/protocol.md
// ("Relay (WebSocket fallback)") is the contract; this file is its framing.
//
// Every WebSocket binary message is one frame:
//
//	frame = type:u8 body
//	0x00 DATAGRAM  body = datagram bytes
//	0x01 OPEN      id:uvarint uni:u8          (0 = bidi, 1 = uni)
//	0x02 DATA      id:uvarint bytes           (1..65536 bytes)
//	0x03 FIN       id:uvarint
//	0x04 RESET     id:uvarint code:uvarint    (sender aborts its write side)
//	0x05 STOP      id:uvarint code:uvarint    (receiver aborts its read side)
//	0x06 CLOSE     code:uvarint reason:utf8   (reason <= 1024 bytes)
//	0x07 PING      token:u64-be
//	0x08 PONG      token:u64-be
//	0x09 WINDOW    id:uvarint increment:uvarint   (stream send credit)
//	0x0a SESSION_WINDOW increment:uvarint         (session send credit)
//
// Integers are the uvarints (LEB128) the rest of the protocol uses
// (encoding/binary, web/src/net/varint.ts). Mux (mux.go) is the
// implementation both ends share: the server's transport.Session adapter
// (transport/relay.go) and the Go test client (neoclient).
package relaymux

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"
)

// FrameType is a frame's first byte.
type FrameType byte

// Frame types.
const (
	FrameDatagram FrameType = 0x00
	FrameOpen     FrameType = 0x01
	FrameData     FrameType = 0x02
	FrameFin      FrameType = 0x03
	FrameReset    FrameType = 0x04
	FrameStop     FrameType = 0x05
	FrameClose    FrameType = 0x06
	FramePing     FrameType = 0x07
	FramePong     FrameType = 0x08
	FrameWindow   FrameType = 0x09
	// FrameSessionWindow grants session-wide send credit.
	FrameSessionWindow FrameType = 0x0a
)

// Limits.
const (
	// MaxMessage is the largest WebSocket message either side sends or
	// accepts.
	MaxMessage = 70000
	// MaxData is the largest DATA payload.
	MaxData = 65536
	// MaxCloseReason is the longest CLOSE reason, in bytes.
	MaxCloseReason = 1024
	// MaxStreamID is the largest stream id (2^53-1, what a JavaScript
	// number holds exactly).
	MaxStreamID = 1<<53 - 1
	// MaxCredit bounds a WINDOW increment and a side's total credit (also
	// 2^53-1).
	MaxCredit = 1<<53 - 1
)

func (t FrameType) String() string {
	switch t {
	case FrameDatagram:
		return "DATAGRAM"
	case FrameOpen:
		return "OPEN"
	case FrameData:
		return "DATA"
	case FrameFin:
		return "FIN"
	case FrameReset:
		return "RESET"
	case FrameStop:
		return "STOP"
	case FrameClose:
		return "CLOSE"
	case FramePing:
		return "PING"
	case FramePong:
		return "PONG"
	case FrameWindow:
		return "WINDOW"
	case FrameSessionWindow:
		return "SESSION_WINDOW"
	}
	return fmt.Sprintf("frame(0x%02x)", byte(t))
}

// Frame is one decoded frame. Which fields are set depends on Type:
// Payload for DATAGRAM and DATA, ID for the stream frames (WINDOW included),
// Uni for OPEN, Code for RESET/STOP/CLOSE, Reason for CLOSE, Token for
// PING/PONG, Increment for WINDOW/SESSION_WINDOW. Payload aliases the parsed
// message.
type Frame struct {
	Type      FrameType
	ID        uint64
	Uni       bool
	Code      uint32
	Reason    string
	Token     uint64
	Increment uint64
	Payload   []byte
}

// ErrMalformed wraps every ParseFrame error.
var ErrMalformed = errors.New("relaymux: malformed frame")

func malformed(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrMalformed, fmt.Sprintf(format, a...))
}

// ParseFrame decodes one message. It checks the encoding only (lengths,
// varints, trailing bytes, UTF-8); stream state is the Mux's business.
func ParseFrame(msg []byte) (Frame, error) {
	if len(msg) == 0 {
		return Frame{}, malformed("empty message")
	}
	if len(msg) > MaxMessage {
		return Frame{}, malformed("message of %d bytes", len(msg))
	}
	f := Frame{Type: FrameType(msg[0])}
	b := msg[1:]
	var err error
	switch f.Type {
	case FrameDatagram:
		f.Payload = b
		return f, nil
	case FrameOpen:
		if f.ID, b, err = readID(b); err != nil {
			return f, err
		}
		if len(b) != 1 || b[0] > 1 {
			return f, malformed("OPEN direction")
		}
		f.Uni = b[0] == 1
		return f, nil
	case FrameData:
		if f.ID, b, err = readID(b); err != nil {
			return f, err
		}
		if len(b) == 0 || len(b) > MaxData {
			return f, malformed("DATA of %d bytes", len(b))
		}
		f.Payload = b
		return f, nil
	case FrameFin:
		if f.ID, b, err = readID(b); err != nil {
			return f, err
		}
		return f, noTrailing(b)
	case FrameReset, FrameStop:
		if f.ID, b, err = readID(b); err != nil {
			return f, err
		}
		if f.Code, b, err = readCode(b); err != nil {
			return f, err
		}
		return f, noTrailing(b)
	case FrameClose:
		if f.Code, b, err = readCode(b); err != nil {
			return f, err
		}
		if len(b) > MaxCloseReason || !utf8.Valid(b) {
			return f, malformed("CLOSE reason")
		}
		f.Reason = string(b)
		return f, nil
	case FramePing, FramePong:
		if len(b) != 8 {
			return f, malformed("%s token of %d bytes", f.Type, len(b))
		}
		f.Token = binary.BigEndian.Uint64(b)
		return f, nil
	case FrameWindow:
		if f.ID, b, err = readID(b); err != nil {
			return f, err
		}
		if f.Increment, b, err = readIncrement(b); err != nil {
			return f, err
		}
		return f, noTrailing(b)
	case FrameSessionWindow:
		if f.Increment, b, err = readIncrement(b); err != nil {
			return f, err
		}
		return f, noTrailing(b)
	}
	return f, malformed("unknown type 0x%02x", msg[0])
}

func readUvarint(b []byte) (uint64, []byte, error) {
	v, n := binary.Uvarint(b)
	if n <= 0 {
		return 0, nil, malformed("varint")
	}
	return v, b[n:], nil
}

func readID(b []byte) (uint64, []byte, error) {
	v, rest, err := readUvarint(b)
	if err == nil && v > MaxStreamID {
		err = malformed("stream id %d", v)
	}
	return v, rest, err
}

func readIncrement(b []byte) (uint64, []byte, error) {
	v, rest, err := readUvarint(b)
	if err == nil && (v == 0 || v > MaxCredit) {
		err = malformed("window increment %d", v)
	}
	return v, rest, err
}

func readCode(b []byte) (uint32, []byte, error) {
	v, rest, err := readUvarint(b)
	if err == nil && v > math.MaxUint32 {
		err = malformed("code %d", v)
	}
	return uint32(v), rest, err
}

func noTrailing(b []byte) error {
	if len(b) != 0 {
		return malformed("%d trailing bytes", len(b))
	}
	return nil
}

// AppendFrame appends f's encoding to dst. It does not validate f beyond
// making a CLOSE reason valid UTF-8 of at most MaxCloseReason bytes.
func AppendFrame(dst []byte, f Frame) []byte {
	dst = append(dst, byte(f.Type))
	switch f.Type {
	case FrameDatagram:
		dst = append(dst, f.Payload...)
	case FrameOpen:
		dst = binary.AppendUvarint(dst, f.ID)
		if f.Uni {
			dst = append(dst, 1)
		} else {
			dst = append(dst, 0)
		}
	case FrameData:
		dst = binary.AppendUvarint(dst, f.ID)
		dst = append(dst, f.Payload...)
	case FrameFin:
		dst = binary.AppendUvarint(dst, f.ID)
	case FrameReset, FrameStop:
		dst = binary.AppendUvarint(dst, f.ID)
		dst = binary.AppendUvarint(dst, uint64(f.Code))
	case FrameClose:
		dst = binary.AppendUvarint(dst, uint64(f.Code))
		dst = append(dst, truncateUTF8(f.Reason, MaxCloseReason)...)
	case FramePing, FramePong:
		dst = binary.BigEndian.AppendUint64(dst, f.Token)
	case FrameWindow:
		dst = binary.AppendUvarint(dst, f.ID)
		dst = binary.AppendUvarint(dst, f.Increment)
	case FrameSessionWindow:
		dst = binary.AppendUvarint(dst, f.Increment)
	}
	return dst
}

// truncateUTF8 makes s valid UTF-8 and cuts it to at most n bytes without
// splitting a rune.
func truncateUTF8(s string, n int) string {
	s = strings.ToValidUTF8(s, "\uFFFD")
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
