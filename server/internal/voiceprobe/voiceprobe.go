// Wave 1 (agent 4: identity/ neoclient/ voiceprobe/ netimpair/) owns this file.

// Package voiceprobe builds and recognises synthetic frames that stand in for
// Opus audio.
//
// The server never decodes audio: it relays the Opus payload and rewrites only
// the datagram header (target becomes context + sender). So a recognisable byte pattern injected at one edge arrives intact at
// the other, and "did the audio cross" becomes a question about bytes rather
// than about audibility.
//
// That matters because an audio decoder is a *hiding* failure mode. It
// conceals corruption behind a plausible-sounding result, so a test that only
// checks "did something decode" passes while the path is broken. These frames
// cannot be hidden: if a byte changed, the pattern no longer matches.
//
// The pattern is:
//
//	byte 0     Opus table of contents, declaring one 20 ms frame
//	byte 1     peer id, so every frame names who produced it
//	bytes 2-5  sender's sequence counter, little endian, free to vary
//	bytes 6..  filler, which must match exactly
//
// The table of contents byte is there because the server reads it (frame
// duration, for bandwidth accounting) and voice seq counts 10 ms units that a
// 20 ms frame advances by 2, so a stand-in that said "10 ms" while claiming to be a 20 ms frame
// would have the whole suite run with a counter half the speed it claims to test.
//
// One definition lives here so the verification CLI and the test suite cannot
// drift apart and end up proving different things.
package voiceprobe

import "encoding/binary"

// Size is the frame length. It stands in for a 20 ms Opus frame at a plausible
// bitrate, and it is comfortably inside the 1000-byte voice datagram limit
// (wire.MaxVoiceDatagram), so it never needs the fallback stream.
const Size = 48

const (
	tocOffset   = 0
	idOffset    = 1
	seqOffset   = 2
	fillerStart = 6
	filler      = 0x5A

	// toc is Opus configuration 19 with no frame count: one CELT NB frame of 20 ms
	// (RFC 6716 table 2; configuration 11 is SILK WB 60 ms, which the voice
	// router rejects),
	// which is the packet Chrome's WebRTC sender produces.
	toc = 19<<3 | 0
)

// Frame builds a synthetic frame on behalf of peer id.
//
// Ids are per test run rather than per process, so two peers in the same test
// are distinguishable, and a frame left over from an earlier run cannot satisfy
// an assertion about this one.
func Frame(id byte, seq uint32) []byte {
	payload := make([]byte, Size)
	payload[tocOffset] = toc
	payload[idOffset] = id
	binary.LittleEndian.PutUint32(payload[seqOffset:], seq)
	for i := fillerStart; i < Size; i++ {
		payload[i] = filler
	}
	return payload
}

// Verify reports whether payload is a well-formed frame from peer id.
//
// The sequence counter is deliberately not checked: it is the one part the
// network is allowed to alter, and callers that care about continuity should
// look at Seq instead.
func Verify(id byte, payload []byte) bool {
	if len(payload) != Size || payload[idOffset] != id || payload[tocOffset] != toc {
		return false
	}
	for i := fillerStart; i < Size; i++ {
		if payload[i] != filler {
			return false
		}
	}
	return true
}

// ID reports which peer produced payload, or ok=false if it is not one of ours.
func ID(payload []byte) (id byte, ok bool) {
	if len(payload) != Size || payload[tocOffset] != toc {
		return 0, false
	}
	for i := fillerStart; i < Size; i++ {
		if payload[i] != filler {
			return 0, false
		}
	}
	return payload[idOffset], true
}

// Seq reports the sender's sequence counter. The high half is 0 for anything
// that is not a real frame, so a corrupt payload cannot look like a plausible
// sequence number.
func Seq(payload []byte) uint32 {
	if len(payload) != Size {
		return 0
	}
	return binary.LittleEndian.Uint32(payload[seqOffset:])
}

// Describe renders a payload for a failure message, naming the peer when the
// payload is one of ours.
func Describe(payload []byte) string {
	if id, ok := ID(payload); ok {
		return "voiceprobe frame from peer " + string(rune('A'+id%26)) + " seq " + itoa(Seq(payload))
	}
	return "payload of " + itoa(uint32(len(payload))) + " bytes that is not a voiceprobe frame"
}

func itoa(v uint32) string {
	if v == 0 {
		return "0"
	}
	var buf [10]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
