//go:build cgo

// Command libneo is mumble-neo's protocol core as a C library for the native
// macOS client: `go build -buildmode=c-archive` (macos/scripts/libneo.sh)
// turns it into the static library inside LibNeo.xcframework. libneo.h, next
// to this file, is the hand-written C contract; this package holds only the
// cgo exports and the trampolines that call the app's callbacks. All logic is
// in server/internal/libneo.
//
// It needs cgo, so a CGO_ENABLED=0 build (the server image) skips it.
package main

/*
#define LIBNEO_TYPES_ONLY
#include <stddef.h>
#include <string.h>
#include "libneo.h"

static inline void neo_tramp_event(neo_callbacks cb, int32_t kind, const uint8_t *pb, size_t len) {
	if (cb.on_event) cb.on_event(cb.ctx, kind, pb, len);
}

// The frame is built here, on the C stack: a Go struct holding pointers to Go
// memory may not be passed to C.
static inline void neo_tramp_voice(neo_callbacks cb, uint32_t sender, uint8_t context, uint8_t flags,
		uint8_t via_stream, uint16_t seq, const float *pos, const uint8_t *opus, size_t opus_len,
		uint64_t recv_mono_ns) {
	if (!cb.on_voice) return;
	neo_voice_frame f = {
		.sender = sender, .context = context, .flags = flags, .via_stream = via_stream, .seq = seq,
		.pos = pos, .opus = opus, .opus_len = opus_len, .recv_mono_ns = recv_mono_ns,
	};
	cb.on_voice(cb.ctx, &f);
}

static inline void neo_tramp_camera(neo_camera_callbacks cb, uint32_t sender, uint32_t share_id, uint8_t layer,
		uint8_t keyframe, uint8_t temporal, uint8_t reset, uint16_t width, uint16_t height, int64_t timestamp_us,
		uint64_t present_mono_ns, const uint8_t *data, size_t len) {
	if (!cb.on_camera_frame) return;
	neo_video_frame f = {
		.sender = sender, .share_id = share_id, .layer = layer, .keyframe = keyframe, .temporal = temporal,
		.reset = reset, .width = width, .height = height, .timestamp_us = timestamp_us,
		.present_mono_ns = present_mono_ns, .data = data, .len = len,
	};
	cb.on_camera_frame(cb.ctx, &f);
}

// The smallest neo_camera_callbacks a host may pass (size, ctx and
// on_camera_frame); later versions only add fields after these.
static inline size_t neo_camera_callbacks_min(void) {
	return offsetof(neo_camera_callbacks, on_camera_frame) + sizeof(void (*)(void));
}

static inline int32_t neo_tramp_sign(neo_callbacks cb, const uint8_t *msg, size_t len, uint8_t *out_sig) {
	return cb.sign ? cb.sign(cb.ctx, msg, len, out_sig) : -1;
}
*/
import "C"

import (
	"errors"
	"fmt"
	"unsafe"

	"github.com/thenets/mumble-neo/server/internal/libneo"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// version is set at link time: -ldflags "-X main.version=…".
var version = "dev"

// maxBuffer bounds every input buffer (control frames are at most 256 KiB,
// blobs far below this).
const maxBuffer = 1 << 30

var (
	clients  libneo.Registry
	versionC = C.CString(libneo.VersionString(version))
)

func main() {}

// The C constants must equal the Go ones: an index out of range of a
// one-element array is a compile error.
func _() {
	var x [1]struct{}
	_ = x[C.NEO_OK-libneo.OK]
	_ = x[C.NEO_EINVAL-libneo.ErrInvalid]
	_ = x[C.NEO_EBADHANDLE-libneo.ErrBadHandle]
	_ = x[C.NEO_ENOTIMPL-libneo.ErrNotImplemented]
	_ = x[C.NEO_EWAIT-libneo.ErrWait]
	_ = x[C.NEO_ENOTSYNCED-libneo.ErrNotSynced]
	_ = x[C.NEO_ESTATE-libneo.ErrState]
	_ = x[C.NEO_EPANIC-libneo.ErrPanic]
	_ = x[C.NEO_ECLOSED-libneo.ErrClosed]
	_ = x[C.NEO_EVENT_STATUS-libneo.EventStatus]
	_ = x[C.NEO_EVENT_SERVER_MESSAGE-libneo.EventServerMessage]
	_ = x[C.NEO_EVENT_STATS-libneo.EventStats]
	_ = x[C.NEO_EVENT_BLOB-libneo.EventBlob]
	_ = x[C.NEO_EVENT_LOG-libneo.EventLog]
	_ = x[C.NEO_VOICE_TERMINATOR-libneo.VoiceTerminator]
	_ = x[C.NEO_VOICE_POSITIONAL-libneo.VoicePositional]
	_ = x[C.NEO_EVENT_CAMERA-libneo.EventCamera]
	_ = x[C.NEO_CAMERA_KEYFRAME-libneo.CameraKeyframe]
	_ = x[C.NEO_CAMERA_SKIPPED-libneo.CameraSkipped]
	_ = x[C.NEO_CAMERA_FAILED-libneo.CameraFailed]
	_ = x[C.NEO_CAMERA_MAX_LAYERS-wire.MaxVideoLayers]
	_ = x[C.NEO_CAMERA_MAX_WATCHED-libneo.MaxWatchedCameras]
}

// sink calls the app's callbacks.
type sink struct{ cb C.neo_callbacks }

func (s *sink) Event(kind int32, payload []byte) {
	C.neo_tramp_event(s.cb, C.int32_t(kind), bytesPtr(payload), C.size_t(len(payload)))
}

func (s *sink) Voice(f *libneo.VoiceFrame) {
	var pos *C.float
	if f.Pos != nil {
		pos = (*C.float)(unsafe.Pointer(&f.Pos[0]))
	}
	via := C.uint8_t(0)
	if f.ViaStream {
		via = 1
	}
	C.neo_tramp_voice(s.cb, C.uint32_t(f.Sender), C.uint8_t(f.Context), C.uint8_t(f.Flags), via,
		C.uint16_t(f.Seq), pos, bytesPtr(f.Opus), C.size_t(len(f.Opus)), C.uint64_t(f.RecvMonoNs))
}

func (s *sink) Sign(msg []byte) ([]byte, error) {
	var sig [64]byte
	if rc := C.neo_tramp_sign(s.cb, bytesPtr(msg), C.size_t(len(msg)), (*C.uint8_t)(unsafe.Pointer(&sig[0]))); rc != 0 {
		return nil, fmt.Errorf("sign callback failed (%d)", int32(rc))
	}
	return sig[:], nil
}

func bytesPtr(b []byte) *C.uint8_t {
	if len(b) == 0 {
		return nil
	}
	return (*C.uint8_t)(unsafe.Pointer(&b[0]))
}

var errBuffer = errors.New("bad buffer")

// goBytes copies a C buffer into Go memory.
func goBytes(p *C.uint8_t, n C.size_t) ([]byte, error) {
	if n == 0 {
		return nil, nil
	}
	if p == nil || n > maxBuffer {
		return nil, errBuffer
	}
	return append([]byte(nil), unsafe.Slice((*byte)(unsafe.Pointer(p)), int(n))...), nil
}

//export neo_version
func neo_version() *C.char { return versionC }

//export neo_client_new
func neo_client_new(cfgPb *C.uint8_t, cfgLen C.size_t, cb *C.neo_callbacks) C.neo_handle {
	return C.neo_handle(libneo.Guard(nil, "neo_client_new", func() int64 {
		if cb == nil {
			return libneo.ErrInvalid
		}
		cfg, err := goBytes(cfgPb, cfgLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		c, err := libneo.NewClient(cfg, &sink{cb: *cb})
		if err != nil {
			return libneo.ErrInvalid
		}
		return clients.Add(c)
	}))
}

// call runs fn on the client with handle h, recovering panics.
func call[T ~int32 | ~int64](h C.neo_handle, name string, fn func(c *libneo.Client) T) T {
	c := clients.Get(int64(h))
	if c == nil {
		return libneo.ErrBadHandle
	}
	return libneo.Guard(c, name, func() T { return fn(c) })
}

//export neo_client_free
func neo_client_free(h C.neo_handle) C.int32_t {
	c := clients.Remove(int64(h))
	if c == nil {
		return libneo.ErrBadHandle
	}
	return C.int32_t(libneo.Guard(c, "neo_client_free", func() int32 {
		c.Disconnect()
		c.Close()
		return libneo.OK
	}))
}

//export neo_connect
func neo_connect(h C.neo_handle, optsPb *C.uint8_t, optsLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_connect", func(c *libneo.Client) int32 {
		opts, err := goBytes(optsPb, optsLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		return c.Connect(opts)
	}))
}

//export neo_disconnect
func neo_disconnect(h C.neo_handle) C.int32_t {
	return C.int32_t(call(h, "neo_disconnect", (*libneo.Client).Disconnect))
}

//export neo_retry_now
func neo_retry_now(h C.neo_handle) C.int32_t {
	return C.int32_t(call(h, "neo_retry_now", (*libneo.Client).RetryNow))
}

//export neo_send
func neo_send(h C.neo_handle, msgPb *C.uint8_t, msgLen C.size_t) C.int64_t {
	return C.int64_t(call(h, "neo_send", func(c *libneo.Client) int64 {
		msg, err := goBytes(msgPb, msgLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		return c.Send(msg)
	}))
}

//export neo_send_voice
func neo_send_voice(h C.neo_handle, target C.uint8_t, seq C.uint16_t, flags C.uint8_t, pos *C.float, opus *C.uint8_t, opusLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_send_voice", func(c *libneo.Client) int32 {
		frame, err := goBytes(opus, opusLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		var p *[3]float32
		if pos != nil {
			p = new([3]float32)
			copy(p[:], unsafe.Slice((*float32)(unsafe.Pointer(pos)), 3))
		}
		return c.SendVoice(uint8(target), uint16(seq), uint8(flags), p, frame)
	}))
}

//export neo_blob_get
func neo_blob_get(h C.neo_handle, hash *C.uint8_t) C.int64_t {
	return C.int64_t(call(h, "neo_blob_get", func(c *libneo.Client) int64 {
		if hash == nil {
			return libneo.ErrInvalid
		}
		b, _ := goBytes(hash, 32)
		return c.BlobGet(b)
	}))
}

//export neo_blob_put
func neo_blob_put(h C.neo_handle, putPb *C.uint8_t, putLen C.size_t, data *C.uint8_t, dataLen C.size_t) C.int64_t {
	return C.int64_t(call(h, "neo_blob_put", func(c *libneo.Client) int64 {
		put, err := goBytes(putPb, putLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		body, err := goBytes(data, dataLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		return c.BlobPut(put, body)
	}))
}

//export neo_blob_cancel
func neo_blob_cancel(h C.neo_handle, id C.int64_t) C.int32_t {
	return C.int32_t(call(h, "neo_blob_cancel", func(c *libneo.Client) int32 { return c.BlobCancel(int64(id)) }))
}

//export neo_set_log_level
func neo_set_log_level(h C.neo_handle, level C.int32_t) C.int32_t {
	return C.int32_t(call(h, "neo_set_log_level", func(c *libneo.Client) int32 {
		if c.SetLogLevel(int32(level)) != nil {
			return libneo.ErrInvalid
		}
		return libneo.OK
	}))
}

//export neo_debug_echo
func neo_debug_echo(h C.neo_handle, text *C.char) C.int32_t {
	return C.int32_t(call(h, "neo_debug_echo", func(c *libneo.Client) int32 {
		if text == nil {
			return libneo.ErrInvalid
		}
		if !c.DebugEcho(C.GoString(text)) {
			return libneo.ErrClosed
		}
		return libneo.OK
	}))
}

// --- camera video ----------------------------------------------------------------

// cameraSink calls the host's neo_camera_callbacks.
type cameraSink struct{ cb C.neo_camera_callbacks }

func b2u8(b bool) C.uint8_t {
	if b {
		return 1
	}
	return 0
}

func (s *cameraSink) CameraFrame(f *libneo.CameraFrame) {
	C.neo_tramp_camera(s.cb, C.uint32_t(f.Sender), C.uint32_t(f.ShareID), C.uint8_t(f.Layer), b2u8(f.Keyframe),
		C.uint8_t(f.Temporal), b2u8(f.Reset), C.uint16_t(f.Width), C.uint16_t(f.Height), C.int64_t(f.TimestampUs),
		C.uint64_t(f.PresentMonoNs), bytesPtr(f.Data), C.size_t(len(f.Data)))
}

//export neo_camera_set_callbacks
func neo_camera_set_callbacks(h C.neo_handle, cb *C.neo_camera_callbacks) C.int32_t {
	return C.int32_t(call(h, "neo_camera_set_callbacks", func(c *libneo.Client) int32 {
		if cb == nil {
			return c.SetCameraSink(nil)
		}
		if cb.size < C.neo_camera_callbacks_min() {
			return libneo.ErrInvalid
		}
		// Copy only the fields this version knows.
		var mine C.neo_camera_callbacks
		C.memcpy(unsafe.Pointer(&mine), unsafe.Pointer(cb), C.neo_camera_callbacks_min())
		mine.size = C.size_t(unsafe.Sizeof(mine))
		return c.SetCameraSink(&cameraSink{cb: mine})
	}))
}

func cameraOpts(c *libneo.Client, p *C.uint8_t, n C.size_t, fn func([]byte) int32) int32 {
	b, err := goBytes(p, n)
	if err != nil {
		return libneo.ErrInvalid
	}
	return fn(b)
}

//export neo_camera_start
func neo_camera_start(h C.neo_handle, optsPb *C.uint8_t, optsLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_start", func(c *libneo.Client) int32 {
		return cameraOpts(c, optsPb, optsLen, c.CameraStart)
	}))
}

//export neo_camera_replace
func neo_camera_replace(h C.neo_handle, optsPb *C.uint8_t, optsLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_replace", func(c *libneo.Client) int32 {
		return cameraOpts(c, optsPb, optsLen, c.CameraReplace)
	}))
}

//export neo_camera_set_quality
func neo_camera_set_quality(h C.neo_handle, quality C.int32_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_set_quality", func(c *libneo.Client) int32 { return c.CameraSetQuality(int32(quality)) }))
}

//export neo_camera_stop
func neo_camera_stop(h C.neo_handle) C.int32_t {
	return C.int32_t(call(h, "neo_camera_stop", (*libneo.Client).CameraStop))
}

//export neo_camera_frame
func neo_camera_frame(h C.neo_handle, captureMonoNs C.uint64_t, out *C.neo_camera_order) C.int64_t {
	return C.int64_t(call(h, "neo_camera_frame", func(c *libneo.Client) int64 {
		if out == nil {
			return libneo.ErrInvalid
		}
		o, tok := c.CameraFrame(uint64(captureMonoNs))
		*out = C.neo_camera_order{}
		if tok < 0 {
			return tok
		}
		out.token = C.uint32_t(max(0, tok))
		out.share_id = C.uint32_t(o.ShareID)
		out.config_gen = C.uint32_t(o.ConfigGen)
		out.fps = C.uint16_t(o.Fps)
		out.temporal_layers = C.uint8_t(o.TemporalLayers)
		out.encode = C.uint8_t(o.Encode)
		n := min(len(o.Layers), C.NEO_CAMERA_MAX_LAYERS)
		out.n_layers = C.uint8_t(n)
		for i := range n {
			l := o.Layers[i]
			out.layers[i] = C.neo_camera_layer_order{
				width: C.uint16_t(l.Width), height: C.uint16_t(l.Height), bitrate: C.uint32_t(l.Bitrate),
				encode: b2u8(l.Encode), keyframe: b2u8(l.Keyframe), paused: b2u8(l.Paused),
			}
		}
		return tok
	}))
}

//export neo_camera_submit
func neo_camera_submit(h C.neo_handle, token C.uint32_t, layer, flags, temporal C.uint8_t, data *C.uint8_t, dataLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_submit", func(c *libneo.Client) int32 {
		frame, err := goBytes(data, dataLen)
		if err != nil {
			return libneo.ErrInvalid
		}
		return c.CameraSubmit(uint32(token), uint8(layer), uint8(flags), uint8(temporal), frame)
	}))
}

//export neo_camera_watch
func neo_camera_watch(h C.neo_handle, setPb *C.uint8_t, setLen C.size_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_watch", func(c *libneo.Client) int32 {
		return cameraOpts(c, setPb, setLen, c.CameraWatch)
	}))
}

//export neo_camera_decoder_reset
func neo_camera_decoder_reset(h C.neo_handle, session C.uint32_t) C.int32_t {
	return C.int32_t(call(h, "neo_camera_decoder_reset", func(c *libneo.Client) int32 { return c.CameraDecoderReset(uint32(session)) }))
}
