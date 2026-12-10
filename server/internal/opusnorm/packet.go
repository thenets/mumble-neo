package opusnorm

import (
	"errors"

	"github.com/thenets/mumble-neo/server/internal/opus"
)

// ErrInvalidPacket: a classic client sent something that is not an Opus
// packet RFC 6716 section 3.2 allows (or one larger than MaxInputBytes). The
// packet is dropped and counted; the stream carries on.
var ErrInvalidPacket = errors.New("opusnorm: invalid opus packet")

// MaxInputBytes bounds the packets Push accepts. A Mumble voice packet fits a
// UDP datagram of about 1 KB; RFC 6716 would allow a 120 ms packet of 48
// frames of 1275 bytes, which no voice client sends.
const MaxInputBytes = 8192

// parsed is a packet split into its frames, without decoding anything.
type parsed struct {
	toc    byte
	frames [][]byte // views into the packet, padding excluded
	// perSamples is each frame's duration at 48 kHz (120 for 2.5 ms up to
	// 2880 for 60 ms).
	perSamples int
}

func (p *parsed) samples() int { return len(p.frames) * p.perSamples }

// frameSamples is the per-frame duration of a TOC configuration in samples
// at 48 kHz (480 for 10 ms).
func frameSamples(toc byte) int {
	return int(opus.FrameDuration(toc).Microseconds() * 48 / 1000)
}

// parse splits a packet into frames following RFC 6716 section 3.2, checking
// every requirement (R1 to R7) a decoder would. It is the repacketizer's
// parsing (opus_packet_parse) in Go, so the fast paths can trust a packet
// they do not decode.
func parse(packet []byte, out *parsed) error {
	if len(packet) == 0 || len(packet) > MaxInputBytes {
		return ErrInvalidPacket
	}
	toc := packet[0]
	out.toc = toc
	out.perSamples = frameSamples(toc)
	out.frames = out.frames[:0]
	data := packet[1:]

	switch toc & 0x3 {
	case 0: // one frame (R2: at most 1275 bytes)
		if len(data) > opus.MaxPacketBytes {
			return ErrInvalidPacket
		}
		out.frames = append(out.frames, data)
	case 1: // two frames of equal size (R3)
		if len(data)%2 != 0 || len(data)/2 > opus.MaxPacketBytes {
			return ErrInvalidPacket
		}
		h := len(data) / 2
		out.frames = append(out.frames, data[:h], data[h:])
	case 2: // two frames, the first one's length coded (R4)
		n1, used, ok := frameLength(data)
		if !ok {
			return ErrInvalidPacket
		}
		data = data[used:]
		if n1 > len(data) || len(data)-n1 > opus.MaxPacketBytes {
			return ErrInvalidPacket
		}
		out.frames = append(out.frames, data[:n1], data[n1:])
	default: // arbitrary count (R5 to R7)
		if len(data) < 1 {
			return ErrInvalidPacket
		}
		ch := data[0]
		data = data[1:]
		count := int(ch & 0x3F)
		if count == 0 || count*out.perSamples > 5760 { // R5: at most 120 ms
			return ErrInvalidPacket
		}
		if ch&0x40 != 0 { // padding: 255 means 254 bytes and another length byte
			pad := 0
			for {
				if len(data) < 1 {
					return ErrInvalidPacket
				}
				b := int(data[0])
				data = data[1:]
				if b == 255 {
					pad += 254
					continue
				}
				pad += b
				break
			}
			if pad > len(data) {
				return ErrInvalidPacket
			}
			data = data[:len(data)-pad]
		}
		if ch&0x80 != 0 { // VBR: every length but the last is coded (R6)
			lengths := make([]int, 0, count)
			for i := 0; i < count-1; i++ {
				n, used, ok := frameLength(data)
				if !ok {
					return ErrInvalidPacket
				}
				data = data[used:]
				lengths = append(lengths, n)
			}
			for _, n := range lengths {
				if n > len(data) {
					return ErrInvalidPacket
				}
				out.frames = append(out.frames, data[:n])
				data = data[n:]
			}
			if len(data) > opus.MaxPacketBytes {
				return ErrInvalidPacket
			}
			out.frames = append(out.frames, data)
		} else { // CBR: the rest splits evenly (R7)
			if len(data)%count != 0 || len(data)/count > opus.MaxPacketBytes {
				return ErrInvalidPacket
			}
			n := len(data) / count
			for i := 0; i < count; i++ {
				out.frames = append(out.frames, data[i*n:(i+1)*n])
			}
		}
	}
	if len(out.frames)*out.perSamples > 5760 {
		return ErrInvalidPacket
	}
	return nil
}

// frameLength reads a coded frame length (RFC 6716 section 3.2.1): one byte
// below 252, else two bytes, the second counting fours.
func frameLength(data []byte) (n, used int, ok bool) {
	if len(data) < 1 {
		return 0, 0, false
	}
	if data[0] < 252 {
		return int(data[0]), 1, true
	}
	if len(data) < 2 {
		return 0, 0, false
	}
	return int(data[1])*4 + int(data[0]), 2, true
}

// single makes a code-0 packet (one frame) of the given TOC configuration,
// mono or stereo as the TOC says.
func single(toc byte, frame []byte) []byte {
	p := make([]byte, 1+len(frame))
	p[0] = toc &^ 0x3
	copy(p[1:], frame)
	return p
}
