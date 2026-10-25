// Package opusnorm turns the Opus a classic Mumble client sends into the
// stream neo clients accept: one 20 ms packet per frame.
//
// A classic client sends 48 kHz Opus, usually mono, in packets of 10, 20, 40
// or 60 ms ("audio per packet" in its settings), each a single frame or
// several. Neo receivers refuse anything but one 20 ms packet
// (web/src/audio/opusToc.ts isVoicePacket, the rule internal/opus Duration
// states), and the classic client must not notice: everything it sends is
// accepted. A Normaliser per talking classic user does the conversion, with
// the cheapest path that works for each packet:
//
//   - pass-through: a mono 20 ms packet, while nothing is buffered, goes
//     out byte for byte (Mumble's default, so the common case costs
//     nothing);
//   - split: a mono multi-frame packet of 20 ms frames (a 40 or 60 ms CELT
//     or hybrid packet) becomes one code-0 packet per frame, without
//     decoding;
//   - re-encode: anything else (10 ms frames, 40 and 60 ms SILK frames,
//     stereo, and audio after a concealed gap that left a partial frame) is
//     decoded to mono PCM, re-chunked into 960-sample frames and encoded
//     again with libopus (VoIP, the given bitrate, constant bitrate as
//     docs/e2ee.md section 6.4 asks, libopus's default complexity).
//
// Gaps in the classic sequence (lost packets, up to 240 ms) are concealed
// with libopus's packet loss concealment, using in-band FEC where the next
// packet has it, so the output stays continuous: its duration is the
// input's plus the concealed gaps, rounded up to 20 ms by End. Stereo is
// downmixed by decoding to mono.
//
// libopus runs as WebAssembly under wazero (libopus.go); the server binary
// keeps CGO_ENABLED=0.
//
// Costs (go test -bench . -run '^$' ./internal/opusnorm/; AMD Ryzen 9
// 5900XT, one core), per 20 ms frame: pass-through 0.07 us and split
// 0.09 us (a copy); re-encoding about 180 us (one encode, about 145 us,
// and one decode, about 45 us: some 2x V8 and 3x native libopus, as
// libopus has no WebAssembly SIMD kernels and wazero checks bounds on
// every memory access), so
// about 1 % of a core per classic user talking with 10, 40 ms SILK or
// 60 ms SILK packets, and nothing for the 20 ms default. Each Normaliser
// owns one module instance with 1 MiB of linear memory (a 512 KiB stack,
// libopus's tables, scratch, one encoder and one decoder; it does not grow
// in use), about 1.2 MB of Go heap in all, made in about 0.25 ms by New
// and released by Close; the first New in a process also compiles the
// module (about 0.15 s). Instances are not shared: a module instance is
// single-threaded, so one instance per Normaliser lets classic speakers be
// processed in parallel without a lock, for a memory cost that only
// talking classic users pay.
package opusnorm

import "fmt"

const (
	// frameSamples20 is one 20 ms frame at 48 kHz, the only output size.
	frameSamples20 = 960
	// unitSamples is one 10 ms unit of the Mumble sequence.
	unitSamples = 480

	// DefaultBitrate is the re-encoding bitrate when New is given none:
	// neo's own voice bitrate (docs/e2ee.md, -max-voice-bandwidth).
	DefaultBitrate = 40000
	minBitrate     = 6000
	maxBitrate     = 510000

	// maxConcealUnits is the longest gap (in 10 ms units) that is
	// concealed: four lost 60 ms packets. libopus's concealment fades to
	// silence after about 100 ms, so a longer gap is a new stretch of speech
	// whose start was lost (or a client whose sequence restarted): what is
	// buffered is flushed and the stream starts over, with no audio
	// invented for the gap.
	maxConcealUnits = 24
	// lateUnits is how far behind the expected sequence a packet may be and
	// still count as late (reordered or duplicated) and be dropped. Further
	// back is a restarted sequence, handled as a new stream.
	lateUnits = 50
)

// Stats counts what a Normaliser did, for logs and tests.
type Stats struct {
	Passed    uint64 // input packets sent out unchanged
	Split     uint64 // multi-frame input packets split without decoding
	Decoded   uint64 // input packets decoded for re-encoding
	Encoded   uint64 // 20 ms packets produced by the encoder
	Invalid   uint64 // input packets dropped as malformed
	Late      uint64 // input packets dropped as late or duplicate
	Concealed uint64 // 10 ms units of lost audio concealed
	Restarts  uint64 // sequence discontinuities (gaps too long to conceal)
	Failures  uint64 // libopus errors (the instance is then rebuilt)
}

// Normaliser converts one classic speaker's Opus stream. Not safe for
// concurrent use: a speaker's packets arrive in order on one goroutine.
type Normaliser struct {
	bitrate int

	in       *instance
	enc, dec uint32

	pcm []int16 // decoded audio not yet encoded, always < 960 samples between calls

	started bool
	expect  uint64 // next expected frame number (10 ms units)

	// The decoder follows the stream only while the re-encode path is in
	// use. warm says it has decoded the audio right before the next packet;
	// otherwise last is the most recent packet it skipped, which is decoded
	// (and discarded) to prime it before it is needed again, so concealment
	// and the first decoded packet continue the audio instead of starting
	// from silence.
	warm bool
	last []byte

	// encStale: output since the encoder's last packet came from another
	// path, so its buffered input (its lookahead) is old audio. It is reset
	// before it is used again.
	encStale bool

	parsed parsed
	stats  Stats
}

// New makes a Normaliser that re-encodes at bitrate bits per second
// (DefaultBitrate when bitrate <= 0; clamped to libopus's 6 to 510 kbit/s).
func New(bitrate int) (*Normaliser, error) {
	if bitrate <= 0 {
		bitrate = DefaultBitrate
	}
	bitrate = min(max(bitrate, minBitrate), maxBitrate)
	n := &Normaliser{bitrate: bitrate, pcm: make([]int16, 0, maxFrameSamples+frameSamples20)}
	if err := n.build(); err != nil {
		return nil, err
	}
	return n, nil
}

// build makes the module instance, encoder and decoder.
func (n *Normaliser) build() error {
	in, err := newInstance()
	if err != nil {
		return err
	}
	enc, err := in.newEncoder(1, appVoIP)
	if err == nil {
		err = in.encoderCtl(enc, ctlSetBitrate, n.bitrate)
	}
	if err == nil {
		err = in.encoderCtl(enc, ctlSetVBR, 0)
	}
	var dec uint32
	if err == nil {
		dec, err = in.newDecoder(1)
	}
	if err != nil {
		in.close()
		return err
	}
	n.in, n.enc, n.dec = in, enc, dec
	n.warm, n.last, n.encStale = false, nil, false
	return nil
}

// Stats returns the counters so far.
func (n *Normaliser) Stats() Stats { return n.stats }

// Push takes one classic packet and its Mumble sequence number (counting
// 10 ms units) and returns the 20 ms packets that are ready: none while a
// partial frame is buffered, one for a 20 ms packet, several for a long
// packet or after a concealed gap.
//
// A malformed packet returns ErrInvalidPacket and changes nothing; the
// caller drops it and carries on. Any other error is a libopus failure: the
// buffered audio is lost and the Normaliser starts over with fresh state,
// still usable.
func (n *Normaliser) Push(packet []byte, frameNumber uint64) ([][]byte, error) {
	if n.in == nil {
		if err := n.build(); err != nil {
			return nil, err
		}
	}
	p := &n.parsed
	if err := parse(packet, p); err != nil {
		n.stats.Invalid++
		return nil, err
	}
	samples := p.samples()
	units := uint64(max(1, (samples+unitSamples/2)/unitSamples))

	var out [][]byte
	var err error
	gap := 0
	if n.started {
		d := int64(frameNumber - n.expect)
		switch {
		case d < 0 && d >= -lateUnits:
			n.stats.Late++
			return nil, nil
		case d > maxConcealUnits || d < 0:
			n.stats.Restarts++
			out = n.End()
			if n.in == nil { // End failed and dropped the instance
				if err := n.build(); err != nil {
					return out, err
				}
			}
		default:
			gap = int(d)
		}
	}
	n.started = true
	n.expect = frameNumber + units

	if gap > 0 {
		out, err = n.conceal(out, packet, gap)
		if err != nil {
			return out, n.fail(err)
		}
	}

	// Stereo packets always go through the decoder (decoding to mono is
	// the downmix); the fast paths only ever forward mono.
	mono := p.toc&0x4 == 0
	switch {
	case mono && len(n.pcm) == 0 && samples == frameSamples20 && len(packet) <= maxOutputBytes:
		n.stats.Passed++
		pkt := append([]byte(nil), packet...)
		n.skip(pkt)
		return append(out, pkt), nil
	case mono && len(n.pcm) == 0 && p.perSamples == frameSamples20 && fitsSplit(p):
		n.stats.Split++
		for _, f := range p.frames {
			out = append(out, single(p.toc, f))
		}
		n.skip(out[len(out)-1])
		return out, nil
	}

	out, err = n.reencode(out, packet, samples)
	if err != nil {
		return out, n.fail(err)
	}
	return out, nil
}

// maxOutputBytes is the largest packet a neo receiver takes (internal/opus
// MaxPacketBytes).
const maxOutputBytes = 1275

func fitsSplit(p *parsed) bool {
	for _, f := range p.frames {
		if 1+len(f) > maxOutputBytes {
			return false
		}
	}
	return true
}

// skip notes a packet sent out without the decoder seeing it.
func (n *Normaliser) skip(pkt []byte) {
	n.warm = false
	n.last = pkt
	n.encStale = true
}

// prime brings the decoder up to the audio just before the next packet, as
// far as it can: by decoding the last skipped packet.
func (n *Normaliser) prime() error {
	if n.warm {
		return nil
	}
	if n.last != nil {
		var err error
		scratch := n.pcm[len(n.pcm):]
		if _, err = n.in.decodeInto(scratch, n.dec, n.last, maxFrameSamples, 1, false); err != nil {
			return err
		}
		n.last = nil
	}
	n.warm = true
	return nil
}

// conceal fills a gap of units 10 ms units before packet: packet loss
// concealment, with the lost audio's tail recovered from packet's in-band
// FEC when it carries any.
func (n *Normaliser) conceal(out [][]byte, packet []byte, units int) ([][]byte, error) {
	if err := n.prime(); err != nil {
		return out, err
	}
	// libopus conceals at most 120 ms per call: plain concealment first,
	// then the last stretch with FEC from packet (the part FEC can cover).
	lost := units * unitSamples
	last := min(lost, maxFrameSamples)
	var err error
	if lost > last {
		if n.pcm, err = n.in.decodeInto(n.pcm, n.dec, nil, lost-last, 1, false); err != nil {
			return out, err
		}
	}
	if n.pcm, err = n.in.decodeInto(n.pcm, n.dec, packet, last, 1, true); err != nil {
		return out, err
	}
	n.stats.Concealed += uint64(units)
	// The decoder has not decoded packet itself yet, and does next.
	return n.drain(out)
}

// reencode decodes packet into the buffer and encodes every full frame.
func (n *Normaliser) reencode(out [][]byte, packet []byte, samples int) ([][]byte, error) {
	if err := n.prime(); err != nil {
		return out, err
	}
	var err error
	n.pcm, err = n.in.decodeInto(n.pcm, n.dec, packet, samples, 1, false)
	if err != nil {
		return out, err
	}
	n.stats.Decoded++
	return n.drain(out)
}

// drain encodes every full 20 ms frame in the buffer.
func (n *Normaliser) drain(out [][]byte) ([][]byte, error) {
	done := 0
	for len(n.pcm)-done >= frameSamples20 {
		pkt, err := n.encodeFrame(n.pcm[done : done+frameSamples20])
		if err != nil {
			return out, err
		}
		out = append(out, pkt)
		done += frameSamples20
	}
	n.pcm = n.pcm[:copy(n.pcm, n.pcm[done:])]
	return out, nil
}

func (n *Normaliser) encodeFrame(frame []int16) ([]byte, error) {
	if n.encStale {
		if err := n.in.encoderCtl(n.enc, ctlResetState, 0); err != nil {
			return nil, err
		}
		n.encStale = false
	}
	pkt, err := n.in.encodeInto(nil, n.enc, frame, 1)
	if err != nil {
		return nil, err
	}
	n.stats.Encoded++
	return pkt, nil
}

// End is the end of a stretch of speech (Mumble's terminator flag): it
// returns what is buffered as a last 20 ms packet, padded with silence, and
// forgets the sequence, so the next Push starts a new stream.
func (n *Normaliser) End() [][]byte {
	var out [][]byte
	if n.in != nil && len(n.pcm) > 0 {
		frame := n.pcm[:frameSamples20]
		clear(frame[len(n.pcm):])
		pkt, err := n.encodeFrame(frame)
		if err != nil {
			_ = n.fail(err)
			return nil
		}
		out = append(out, pkt)
	}
	n.pcm = n.pcm[:0]
	n.started = false
	n.last = nil
	n.warm = false
	n.encStale = true
	if n.in != nil {
		if err := n.in.resetDecoder(n.dec); err != nil {
			_ = n.fail(err)
		}
	}
	return out
}

// fail drops an instance that returned an error (after a trap its memory
// cannot be trusted) and the stream state; the next Push builds a new one.
func (n *Normaliser) fail(err error) error {
	n.stats.Failures++
	n.in.close()
	n.in = nil
	n.pcm = n.pcm[:0]
	n.started = false
	return fmt.Errorf("opusnorm: stream reset: %w", err)
}

// Close releases the module instance. The Normaliser must not be used after.
func (n *Normaliser) Close() {
	n.in.close()
	n.in = nil
}
