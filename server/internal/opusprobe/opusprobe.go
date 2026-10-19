// Package opusprobe is a test-only libopus decode check: it wraps the real
// codec so a test can answer a question byte counting cannot -- is this Opus
// packet genuinely decodable audio, and how long is it?
//
// Nothing in the server binary imports it; internal/opus's tests use it to
// check the header-only duration parser against what libopus itself decodes.
// internal/voiceprobe injects a recognisable byte pattern and proves the
// *path* moved it, which is the right tool for routing tests; it says nothing
// about whether a decoder would accept the bytes.
//
// So this package talks to libopus rather than reimplementing a decoder: an
// encoder for producing genuinely valid Opus, and a decoder for proving that a
// packet decodes to the duration its header claims.
//
// libopus is loaded with dlopen rather than linked, for two reasons. Linking
// would make every `go test ./...` on a machine without libopus-dev a build
// failure, which is a worse outcome than a test that reports it could not find
// the library; and dlopen lets a test point at a specific build (see
// MN_OPUS_LIB) when the system one is absent or too old.
package opusprobe

import (
	"errors"
	"fmt"
	"sync"
)

// Sample rate and framing constants the decode check uses.
const (
	// SampleRate is the decode rate: Opus always decodes to 48 kHz
	// regardless of what was encoded.
	SampleRate = 48000
	// FrameSize is one 10 ms frame of stereo audio in samples: 480 per
	// channel, doubled because the decoder is created in stereo mode.
	FrameSize = 960
	// FrameMillis is the duration unit packet lengths are checked against.
	FrameMillis = 10
	// MaxPacketBytes is the largest Opus packet a decoder must accept (60 ms).
	MaxPacketBytes = 1275 * 6
)

// ErrUnavailable means no usable libopus was found. Callers should skip rather
// than fail: the assertions that need it are about codec behaviour, and a
// machine without the codec should not turn them into a false failure. Available
// reports it so a test can say so loudly in its log.
var ErrUnavailable = errors.New("opusprobe: libopus is not available")

// Load reports whether the codec can be used, and why not when it cannot.
//
// Looked up once per process: dlopen plus dlsym is cheap but not free, and a
// test that asks on every frame would be measuring the wrong thing.
var Load = sync.OnceValue(func() error {
	if err := dlOpen(); err != nil {
		return fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	if err := bindSymbols(); err != nil {
		return fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	return nil
})

// Available reports whether libopus was found.
func Available() bool { return Load() == nil }

// Decoder turns Opus packets into PCM.
//
// One decoder must not see two speakers' audio: Opus is a stateful stream, and
// interleaving packets from different encoders produces noise rather than an
// error. That is why this is a value with its own state rather than a function.
type Decoder struct {
	state *decoderState
}

// NewDecoder creates a stereo decoder at 48 kHz.
//
// Stereo decodes any packet, mono or stereo, so one decoder covers every
// encoder configuration a test produces; FrameSize accounts for the two
// channels.
func NewDecoder() (*Decoder, error) {
	if err := Load(); err != nil {
		return nil, err
	}
	state, err := newDecoderState()
	if err != nil {
		return nil, err
	}
	return &Decoder{state: state}, nil
}

// Close releases the decoder.
func (d *Decoder) Close() {
	if d != nil && d.state != nil {
		d.state.close()
	}
}

// PacketSamples reports how many samples per channel libopus would decode this
// packet into.
//
// This is libopus's own answer to "how long is this packet", the reference the
// header-only parser in internal/opus is checked against.
func (d *Decoder) PacketSamples(packet []byte) (int, error) {
	if d == nil || d.state == nil {
		return 0, ErrUnavailable
	}
	return d.state.packetSamples(packet)
}

// Decode decodes one packet into interleaved stereo float samples.
//
// An empty packet is not an error: it tells the decoder that audio was lost,
// and libopus returns concealment audio for it. Callers that
// only care about real audio should skip empties themselves.
func (d *Decoder) Decode(packet []byte) ([]float32, error) {
	if d == nil || d.state == nil {
		return nil, ErrUnavailable
	}
	return d.state.decode(packet)
}

// Encoder produces Opus packets from PCM, so a test can use genuinely encoded
// audio rather than a byte pattern that merely looks like it.
type Encoder struct {
	state *encoderState
}

// NewEncoder creates a 48 kHz encoder at bitrate, with channels channels.
//
// The channel count changes the packets' configuration, not their validity;
// tests cover both.
func NewEncoder(bitrate, channels int) (*Encoder, error) {
	if err := Load(); err != nil {
		return nil, err
	}
	state, err := newEncoderState(bitrate, channels)
	if err != nil {
		return nil, err
	}
	return &Encoder{state: state}, nil
}

// Close releases the encoder.
func (e *Encoder) Close() {
	if e != nil && e.state != nil {
		e.state.close()
	}
}

// Encode encodes one frame of interleaved stereo samples and returns the packet.
//
// One Opus frame per call, so each packet is exactly one frame: the shape the
// voice router relays.
func (e *Encoder) Encode(pcm []float32) ([]byte, error) {
	if e == nil || e.state == nil {
		return nil, ErrUnavailable
	}
	return e.state.encode(pcm)
}
