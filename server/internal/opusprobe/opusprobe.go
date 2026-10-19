// Wave 1 (agent 5: voice/ opus/) owns this file.

// Package opusprobe wraps the real libopus codec so a test can answer a question
// byte counting cannot: is this Opus packet something a native Mumble client
// would actually play?
//
// It exists for the interop tests. internal/voiceprobe injects a recognisable
// byte pattern and proves the *path* moved it, which is the right tool for
// everything inside the gateway. It is the wrong tool for the question a
// desktop Mumble client asks, because that client hands the payload to libopus
// and drops anything the decoder will not accept -- see AudioOutputSpeech::addFrameToBuffer
// in mumble-voip/mumble, which drops any packet whose sample count is not a
// multiple of its 10 ms frame. A gateway can relay every byte correctly and
// still be inaudible.
//
// So this package talks to the same library the real client does, rather than
// reimplementing a decoder: an encoder for producing genuinely valid Opus, and a
// decoder for proving that what arrived is genuinely decodable audio.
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

// Sample rate and framing constants, all of which a native Mumble client fixes
// rather than negotiates.
const (
	// SampleRate is what Mumble decodes at. Audio::inputSampleRate is 48000
	// and Opus is always decoded to 48 kHz regardless of what was encoded.
	SampleRate = 48000
	// FrameSize is one 10 ms frame of stereo audio in samples: 480 per channel,
	// doubled because Mumble's decoder is always created in stereo mode.
	FrameSize = 960
	// FrameMillis is the frame duration the jitter buffer is sized for.
	FrameMillis = 10
	// MaxPacketBytes is the largest Opus packet a decoder must accept (60 ms).
	MaxPacketBytes = 1275 * 6
)

// ErrUnavailable means no usable libopus was found. Callers should skip rather
// than fail: the interop assertions that need it are about audio fidelity, and a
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

// Decoder turns Opus packets into PCM, the way a native client's output path
// does.
//
// One decoder must not see two speakers' audio: Opus is a stateful stream, and
// interleaving packets from different encoders produces noise rather than an
// error. That is why this is a value with its own state rather than a function.
type Decoder struct {
	state *decoderState
}

// NewDecoder creates a stereo decoder at 48 kHz.
//
// Stereo is not a preference. Mumble always creates its decoder in stereo mode
// and multiplies libopus's per-channel sample count by two before using it, so a
// mono decoder here would report the wrong frame size and quietly disagree with
// every native client.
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
// A native client uses exactly this to decide whether to play the packet at all:
// AudioOutputSpeech computes samples = get_nb_samples(...) * 2 and drops the
// packet unless that is a multiple of the 10 ms frame size. So this is the
// function whose answer decides whether a browser user is audible.
func (d *Decoder) PacketSamples(packet []byte) (int, error) {
	if d == nil || d.state == nil {
		return 0, ErrUnavailable
	}
	return d.state.packetSamples(packet)
}

// Decode decodes one packet into interleaved stereo float samples.
//
// An empty packet is not an error: Mumble uses one to tell the decoder that
// audio was lost, and libopus returns concealment audio for it. Callers that
// only care about real audio should skip empties themselves.
func (d *Decoder) Decode(packet []byte) ([]float32, error) {
	if d == nil || d.state == nil {
		return nil, ErrUnavailable
	}
	return d.state.decode(packet)
}

// Encoder produces Opus packets from PCM, so a test can inject audio that a
// native client genuinely produced rather than a byte pattern that merely looks
// like one.
type Encoder struct {
	state *encoderState
}

// NewEncoder creates a 48 kHz encoder at bitrate, with channels channels.
//
// The channel count matters for interop realism rather than for validity: Mumble's
// own microphone encoder is mono, while Chrome's WebRTC sender is stereo, and a
// test claiming to represent a browser should use stereo.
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
// One Opus frame per call, and no packet may contain more than one frame: a
// Mumble receiver treats every packet as one frame's worth of audio, so a
// multi-frame packet would be played with the wrong duration.
func (e *Encoder) Encode(pcm []float32) ([]byte, error) {
	if e == nil || e.state == nil {
		return nil, ErrUnavailable
	}
	return e.state.encode(pcm)
}
