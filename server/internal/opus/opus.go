// Wave 1 (agent 5: voice/ opus/) owns this file.

package opus

// Opus packet durations, for Mumble's stream position counter.
//
// The gateway never decodes audio -- that is the whole point of the design, and
// there is no codec dependency anywhere in this module. It does, however, have to
// count it: Mumble's `frame_number` is a position in the audio timeline measured in
// 10 ms units, and every Mumble client uses that counter to place an incoming packet
// in its jitter buffer. A counter that runs at the wrong rate is a receiver whose
// buffer starves or overruns, which sounds like silence or like a stutter depending
// on the direction of the error.
//
// The duration is readable without decoding anything. RFC 6716 section 3.1 puts the
// mode, bandwidth and per-frame duration in the top five bits of the packet's first
// byte, and the number of frames in the next two, so the whole packet's length in 10
// ms units follows from a header. That is why this is affordable here and why it is
// not the same thing as decoding: no audio is reconstructed, and nothing is
// re-encoded.

// DefaultFrameUnits is the duration assumed for a packet whose table of contents
// cannot be read: one 20 ms frame, which is what both Chrome and Firefox put on the
// wire and therefore what WebTransport and WebCodecs would have to match.
const DefaultFrameUnits = 2

// frameTenths holds each configuration's per-frame duration in tenths of a
// millisecond, so 100 is 10 ms and 25 is 2.5 ms.
//
// This is RFC 6716 Table 2. The layout is not obvious enough to write from memory --
// an earlier version of this file had the 8-11 configurations as CELT at
// 2.5/5/10/20 ms rather than SILK wideband at 10/20/40/60 ms, which silently halved
// every count for the packets libopus actually emits -- so the table is transcribed
// from the RFC's own grouping rather than from a flat list of durations.
var frameTenths = [32]uint64{
	100, 200, 400, 600, // 0-3    SILK, narrowband
	100, 200, 400, 600, // 4-7    SILK, medium bandwidth
	100, 200, 400, 600, // 8-11   SILK, wideband
	100, 200, // 12-13 hybrid, super wideband
	100, 200, // 14-15 hybrid, full bandwidth
	25, 50, 100, 200, // 16-19 CELT, narrowband
	25, 50, 100, 200, // 20-23 CELT, wideband
	25, 50, 100, 200, // 24-27 CELT, super wideband
	25, 50, 100, 200, // 28-31 CELT, full bandwidth
}

// FrameUnits is how many 10 ms units of audio an Opus packet holds.
//
// The two cases that are not exact are worth stating rather than hiding:
//
//   - A packet shorter than 10 ms cannot be expressed in 10 ms units. It reports one
//     unit, which overstates a run of them; the alternative is to report zero, and a
//     counter that does not advance throws away the position it has established.
//   - A packet whose first byte is not a readable table of contents is counted as the
//     20 ms frame every WebRTC sender produces, which is the only duration the gateway
//     can assume when it cannot read one.
func FrameUnits(packet []byte) uint64 {
	if len(packet) == 0 {
		return DefaultFrameUnits
	}

	tenths := frameTenths[packet[0]>>3]

	var frames int
	switch packet[0] & 0x3 {
	case 0:
		// One frame.
		frames = 1
	case 1, 2:
		// Two frames, either the same compressed size or two different ones. Either
		// way the audio is two frames long.
		frames = 2
	default:
		// An arbitrary number of frames, counted in the low six bits of the byte after
		// the table of contents. This is the form libopus uses for anything longer than
		// one frame, so it is the common case rather than the exotic one.
		if len(packet) < 2 {
			frames = 1
		} else {
			frames = int(packet[1] & 0x3F)
		}
	}
	if frames < 1 {
		frames = 1
	}

	// Tenths of a millisecond to 10 ms units, rounded, with a floor of one so the
	// counter always moves.
	units := (uint64(frames)*tenths + 50) / 100
	if units < 1 {
		return 1
	}
	return units
}
