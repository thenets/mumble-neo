//go:build cgo

// Wave 1 (agent 5: voice/ opus/) owns this file.

package opusprobe

/*
#cgo LDFLAGS: -ldl

#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// The libopus entry points, declared by hand rather than by including opus.h.
//
// opus.h is deliberately not included: this package must build on a machine
// with no libopus-dev installed, which is the whole reason the library is loaded
// at run time rather than linked. libopus's ABI is stable, and these six
// functions plus two ctl calls are all a test needs.
//
// The ctl calls are variadic in C. Forwarding the argument as a long is safe for
// the integer requests used here: libopus reads it back as an int, and on the
// platforms this package builds for an int is carried in the low half of the
// argument register.

typedef void *mn_decoder;
typedef void *mn_encoder;

static void *mn_lib;
static char mn_err[512];

static mn_decoder (*p_decoder_create)(int, int, int *);
static int (*p_decoder_ctl)(void *, int, long);
static int (*p_decoder_get_nb_samples)(const void *, const unsigned char *, int);
static int (*p_decode_float)(void *, const unsigned char *, int, float *, int, int);
static void (*p_decoder_destroy)(void *);

static mn_encoder (*p_encoder_create)(int, int, int, int *);
static int (*p_encoder_ctl)(void *, int, long);
static int (*p_encode)(void *, const short *, int, unsigned char *, int);
static void (*p_encoder_destroy)(void *);

static void *mn_sym(void *handle, const char *name) {
	void *sym = dlsym(handle, name);
	if (!sym) {
		snprintf(mn_err, sizeof(mn_err), "libopus has no symbol %s", name);
		return NULL;
	}
	return sym;
}

// mn_open finds libopus. An explicit path from MN_OPUS_LIB wins, then the
// loader's own search, then the handful of places distributions put it.
static int mn_open(const char *explicit_path) {
	const char *candidates[8];
	int n = 0;

	if (explicit_path && explicit_path[0]) {
		candidates[n++] = explicit_path;
	}
	candidates[n++] = "libopus.so.0";
	candidates[n++] = "libopus.so";
	candidates[n++] = "/usr/lib/x86_64-linux-gnu/libopus.so.0";
	candidates[n++] = "/usr/lib64/libopus.so.0";
	candidates[n++] = "/usr/lib/libopus.so.0";
	candidates[n++] = "/usr/local/lib/libopus.so.0";
	candidates[n] = NULL;

	for (int i = 0; i < n; i++) {
		mn_lib = dlopen(candidates[i], RTLD_LAZY | RTLD_LOCAL);
		if (mn_lib) {
			return 0;
		}
	}

	snprintf(mn_err, sizeof(mn_err), "dlopen failed for every candidate (last: %s)", dlerror());
	return -1;
}

static int mn_bind(void) {
	p_decoder_create         = (mn_decoder (*)(int, int, int *)) mn_sym(mn_lib, "opus_decoder_create");
	p_decoder_ctl            = (int (*)(void *, int, long)) mn_sym(mn_lib, "opus_decoder_ctl");
	p_decoder_get_nb_samples = (int (*)(const void *, const unsigned char *, int)) mn_sym(mn_lib, "opus_decoder_get_nb_samples");
	p_decode_float           = (int (*)(void *, const unsigned char *, int, float *, int, int)) mn_sym(mn_lib, "opus_decode_float");
	p_decoder_destroy        = (void (*)(void *)) mn_sym(mn_lib, "opus_decoder_destroy");
	p_encoder_create         = (mn_encoder (*)(int, int, int, int *)) mn_sym(mn_lib, "opus_encoder_create");
	p_encoder_ctl            = (int (*)(void *, int, long)) mn_sym(mn_lib, "opus_encoder_ctl");
	p_encode                 = (int (*)(void *, const short *, int, unsigned char *, int)) mn_sym(mn_lib, "opus_encode");
	p_encoder_destroy        = (void (*)(void *)) mn_sym(mn_lib, "opus_encoder_destroy");

	if (!p_decoder_create || !p_decoder_ctl || !p_decoder_get_nb_samples || !p_decode_float ||
	    !p_decoder_destroy || !p_encoder_create || !p_encoder_ctl || !p_encode || !p_encoder_destroy) {
		return -1;
	}
	return 0;
}

static const char *mn_last_error(void) { return mn_err; }

// The requests below are opus_defines.h's, spelled out so no header is needed.
enum {
	MN_OPUS_SET_APPLICATION      = 4000,
	MN_OPUS_SET_BITRATE          = 4002,
	MN_OPUS_SET_VBR              = 4006,
	MN_OPUS_SET_INBAND_FEC       = 4012,
	MN_OPUS_SET_PACKET_LOSS_PERC = 4014,
	MN_OPUS_SET_SIGNAL           = 4024,
	MN_OPUS_APPLICATION_VOIP     = 2048,
	MN_OPUS_SIGNAL_VOICE         = 3001,
	MN_OK                        = 0,
	MN_MAX_PACKET                = 1500,
};

// A decoder state plus the scratch buffer its decodes land in, so one malloc
// serves every frame.
struct mn_decoder_state {
	mn_decoder dec;
	float *pcm;
	int capacity;
};

static struct mn_decoder_state *mn_decoder_new(int sample_rate, int channels) {
	struct mn_decoder_state *s = calloc(1, sizeof(*s));
	int err = MN_OK;

	if (!s) {
		return NULL;
	}
	s->dec = p_decoder_create(sample_rate, channels, &err);
	if (!s->dec) {
		snprintf(mn_err, sizeof(mn_err), "opus_decoder_create failed: %d", err);
		free(s);
		return NULL;
	}
	s->capacity = sample_rate * channels * 120 / 1000; // 120 ms: more than any single packet
	s->pcm      = malloc(sizeof(float) * s->capacity);
	if (!s->pcm) {
		p_decoder_destroy(s->dec);
		free(s);
		return NULL;
	}
	return s;
}

static void mn_decoder_free(struct mn_decoder_state *s) {
	if (!s) {
		return;
	}
	p_decoder_destroy(s->dec);
	free(s->pcm);
	free(s);
}

static int mn_packet_samples(struct mn_decoder_state *s, const unsigned char *data, int len) {
	return p_decoder_get_nb_samples(s->dec, data, len);
}

static int mn_decode(struct mn_decoder_state *s, const unsigned char *data, int len, float **out) {
	// A NULL payload with length zero is how a receiver tells the decoder that
	// audio was lost; libopus returns concealment audio for it.
	int samples = p_decode_float(s->dec, data, len, s->pcm, s->capacity, 0);
	if (samples < 0) {
		snprintf(mn_err, sizeof(mn_err), "opus_decode_float failed: %d", samples);
		return samples;
	}
	*out = s->pcm;
	return samples;
}

struct mn_encoder_state {
	mn_encoder enc;
};

static struct mn_encoder_state *mn_encoder_new(int sample_rate, int channels, int bitrate) {
	struct mn_encoder_state *s = calloc(1, sizeof(*s));
	int err                   = MN_OK;

	if (!s) {
		return NULL;
	}
	s->enc = p_encoder_create(sample_rate, channels, MN_OPUS_APPLICATION_VOIP, &err);
	if (!s->enc) {
		snprintf(mn_err, sizeof(mn_err), "opus_encoder_create failed: %d", err);
		free(s);
		return NULL;
	}

	// The same settings Mumble's own AudioInput uses: voice mode, constant bitrate,
	// in-band FEC on and a nominal 5% packet loss assumption. Getting these close
	// matters because the test's claim is "a native client would play this", and a
	// packet from a differently configured encoder is a weaker stand-in for one.
	p_encoder_ctl(s->enc, MN_OPUS_SET_BITRATE, (long) bitrate);
	p_encoder_ctl(s->enc, MN_OPUS_SET_VBR, 0);
	p_encoder_ctl(s->enc, MN_OPUS_SET_INBAND_FEC, 1);
	p_encoder_ctl(s->enc, MN_OPUS_SET_PACKET_LOSS_PERC, 5);
	p_encoder_ctl(s->enc, MN_OPUS_SET_SIGNAL, MN_OPUS_SIGNAL_VOICE);
	p_encoder_ctl(s->enc, MN_OPUS_SET_APPLICATION, MN_OPUS_APPLICATION_VOIP);
	return s;
}

static void mn_encoder_free(struct mn_encoder_state *s) {
	if (!s) {
		return;
	}
	p_encoder_destroy(s->enc);
	free(s);
}

static int mn_encode(struct mn_encoder_state *s, const short *pcm, int samples, unsigned char *out, int out_cap) {
	int n = p_encode(s->enc, pcm, samples, out, out_cap);
	if (n < 0) {
		snprintf(mn_err, sizeof(mn_err), "opus_encode failed: %d", n);
	}
	return n;
}
*/
import "C"

import (
	"fmt"
	"os"
	"runtime"
	"unsafe"
)

// dlOpen loads the library. MN_OPUS_LIB names an exact file, which is how a
// machine without a system libopus points at one built elsewhere.
//
// The handle is deliberately kept for the life of the process: closing it would
// invalidate every decoder and encoder state built from it, and nothing here
// outlives the test binary anyway.
func dlOpen() error {
	if path := os.Getenv("MN_OPUS_LIB"); path != "" {
		cpath := C.CString(path)
		defer C.free(unsafe.Pointer(cpath))
		if C.mn_open(cpath) != 0 {
			return fmt.Errorf("%s", C.GoString(C.mn_last_error()))
		}
		return nil
	}
	if C.mn_open(nil) != 0 {
		return fmt.Errorf("%s", C.GoString(C.mn_last_error()))
	}
	return nil
}

// bindSymbols resolves the entry points.
func bindSymbols() error {
	if C.mn_bind() != 0 {
		return fmt.Errorf("%s", C.GoString(C.mn_last_error()))
	}
	return nil
}

// decoderState owns one native decoder plus its output buffer.
type decoderState struct {
	c    *C.struct_mn_decoder_state
	view []float32
}

// newDecoderState creates a decoder that stays alive until close.
func newDecoderState() (*decoderState, error) {
	c := C.mn_decoder_new(C.int(SampleRate), 2)
	if c == nil {
		return nil, fmt.Errorf("opusprobe: %s", C.GoString(C.mn_last_error()))
	}
	return &decoderState{c: c}, nil
}

func (s *decoderState) close() {
	if s.c != nil {
		C.mn_decoder_free(s.c)
		s.c = nil
	}
}

// packetSamples reports per-channel sample count, which is what libopus returns
// and what a Mumble receiver multiplies by two.
func (s *decoderState) packetSamples(packet []byte) (int, error) {
	if len(packet) == 0 {
		return 0, nil
	}
	if len(packet) > MaxPacketBytes {
		return 0, fmt.Errorf("opusprobe: packet of %d bytes exceeds the Opus maximum", len(packet))
	}
	buf := C.CBytes(packet)
	defer C.free(buf)

	n := C.mn_packet_samples(s.c, (*C.uchar)(buf), C.int(len(packet)))
	if n < 0 {
		return 0, fmt.Errorf("opusprobe: %s", C.GoString(C.mn_last_error()))
	}
	return int(n), nil
}

// decode runs one packet through libopus and copies the PCM out.
//
// The copy is deliberate: the scratch buffer belongs to the decoder state, and
// a caller collecting frames across many packets would otherwise see them all
// alias the same memory.
func (s *decoderState) decode(packet []byte) ([]float32, error) {
	if len(packet) > MaxPacketBytes {
		return nil, fmt.Errorf("opusprobe: packet of %d bytes exceeds the Opus maximum", len(packet))
	}

	var pcm *C.float
	var n C.int
	if len(packet) == 0 {
		// Loss concealment: a receiver signals a gap with an empty packet.
		n = C.mn_decode(s.c, nil, 0, &pcm)
	} else {
		buf := C.CBytes(packet)
		n = C.mn_decode(s.c, (*C.uchar)(buf), C.int(len(packet)), &pcm)
		C.free(buf)
	}
	if n < 0 {
		return nil, fmt.Errorf("opusprobe: %s", C.GoString(C.mn_last_error()))
	}

	out := make([]float32, int(n))
	if n > 0 {
		src := unsafe.Slice(pcm, int(n))
		for i := range out {
			out[i] = float32(src[i])
		}
	}
	runtime.KeepAlive(s)
	return out, nil
}

// encoderState owns one native encoder.
//
// channels is kept because libopus's frame_size argument is per channel while the
// PCM handed to us is interleaved. Passing the whole buffer length instead encodes
// twice the audio, reads past the end of the frame, and produces a packet the
// decoder reports as twice as long -- which is exactly the sort of mismatch a test
// about packet duration has to catch, so it is worth naming.
type encoderState struct {
	c        *C.struct_mn_encoder_state
	channels int
}

// newEncoderState creates an encoder sized for voice at bitrate.
func newEncoderState(bitrate, channels int) (*encoderState, error) {
	if channels < 1 || channels > 2 {
		return nil, fmt.Errorf("opusprobe: %d channels is not something Mumble or a browser sends", channels)
	}
	c := C.mn_encoder_new(C.int(SampleRate), C.int(channels), C.int(bitrate))
	if c == nil {
		return nil, fmt.Errorf("opusprobe: %s", C.GoString(C.mn_last_error()))
	}
	return &encoderState{c: c, channels: channels}, nil
}

func (s *encoderState) close() {
	if s.c != nil {
		C.mn_encoder_free(s.c)
		s.c = nil
	}
}

// encode turns interleaved float samples into one Opus packet. libopus takes
// 16-bit PCM, so the conversion happens here.
func (s *encoderState) encode(pcm []float32) ([]byte, error) {
	samples := len(pcm)
	if samples == 0 {
		return nil, fmt.Errorf("opusprobe: no samples to encode")
	}

	shorts := make([]C.short, samples)
	for i, v := range pcm {
		s := v * 32767
		switch {
		case s > 32767:
			s = 32767
		case s < -32768:
			s = -32768
		}
		shorts[i] = C.short(s)
	}

	if samples%s.channels != 0 {
		return nil, fmt.Errorf("opusprobe: %d interleaved samples is not %d whole frames", samples, s.channels)
	}
	out := make([]C.uchar, 1275)
	n := C.mn_encode(s.c, &shorts[0], C.int(samples/s.channels), &out[0], C.int(len(out)))
	if n < 0 {
		return nil, fmt.Errorf("opusprobe: %s", C.GoString(C.mn_last_error()))
	}
	return C.GoBytes(unsafe.Pointer(&out[0]), C.int(n)), nil
}
