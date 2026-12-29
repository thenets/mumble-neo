/*
 * libneo: the C ABI of the Mumble Neo client core, implemented in Rust by
 * core/neo-ffi. This header is the contract the native apps build against
 * (Swift through module.modulemap next to it, C# through LibraryImport,
 * C tests directly). docs/libneo.md says what every call and event means;
 * proto/libneo/v1/libneo.proto defines the byte buffers.
 *
 * Kept equal to the Rust exports by core/interop/check-signatures.sh
 * (cbindgen's declarations against these) and by core/neo-ffi/tests/
 * abi_check.c (every prototype links, the struct layouts, the answers of a
 * client that is not connected).
 *
 * Rules, in short (docs/libneo.md, "Rules"):
 *   - every input is a pointer and a length, copied before the call returns;
 *   - a buffer passed to a callback is valid only during that call;
 *   - callbacks never block and never call back into libneo;
 *   - neo_client_free waits until no callback is in flight; never call it
 *     from a callback.
 */
#ifndef LIBNEO_H
#define LIBNEO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- result codes: negative values are errors ---- */
#define NEO_OK 0
#define NEO_EINVAL (-1)      /* null pointer, bad length, unparsable buffer, out of range */
#define NEO_EBADHANDLE (-2)  /* no live client has this handle; handles are never reused */
#define NEO_ENOTIMPL (-3)    /* reserved; nothing returns it */
#define NEO_EWAIT (-4)       /* dropped, not sent: a full queue or no usable key yet */
#define NEO_ENOTSYNCED (-5)  /* neo_send_voice with no connected session */
#define NEO_ESTATE (-6)      /* the call does not fit the connection state */
#define NEO_EPANIC (-7)      /* the core panicked; a LOG event carries the details */
#define NEO_ECLOSED (-8)     /* the client is being freed */

/* ---- on_event kinds (libneo.v1.EventKind) ---- */
#define NEO_EVENT_STATUS 1          /* libneo.v1.Status */
#define NEO_EVENT_SERVER_MESSAGE 2  /* raw neo.v1.ServerMessage */
#define NEO_EVENT_STATS 3           /* libneo.v1.Stats */
#define NEO_EVENT_BLOB 4            /* libneo.v1.BlobEvent */
#define NEO_EVENT_LOG 5             /* libneo.v1.Log */
#define NEO_EVENT_CAMERA 6          /* libneo.v1.CameraEvent */

/* ---- log levels (libneo.v1.LogLevel) ---- */
#define NEO_LOG_DEBUG 1
#define NEO_LOG_INFO 2
#define NEO_LOG_WARN 3
#define NEO_LOG_ERROR 4

/* ---- voice ---- */
#define NEO_VOICE_TERMINATOR 0x1  /* last frame of a talk spurt, empty Opus */
#define NEO_VOICE_POSITIONAL 0x2  /* pos holds x, y, z */

#define NEO_TARGET_CHANNEL 0      /* 1-30: a VoiceTargetSet id */
#define NEO_TARGET_LOOPBACK 31

#define NEO_CONTEXT_NORMAL 0
#define NEO_CONTEXT_SHOUT 1
#define NEO_CONTEXT_WHISPER 2
#define NEO_CONTEXT_LISTEN 3
#define NEO_CONTEXT_LOOPBACK 31

/* ---- camera video ---- */
#define NEO_CAMERA_KEYFRAME 0x1  /* neo_camera_submit flags */
#define NEO_CAMERA_SKIPPED 0x2
#define NEO_CAMERA_FAILED 0x4

#define NEO_CAMERA_MAX_LAYERS 2    /* simulcast: the top size and half of it */
#define NEO_CAMERA_MAX_WATCHED 25  /* a longer wanted set is cut */

#define NEO_CAMERA_QUALITY_AUTO 0  /* libneo.v1.CameraQuality */
#define NEO_CAMERA_QUALITY_HIGH 1
#define NEO_CAMERA_QUALITY_MID 2
#define NEO_CAMERA_QUALITY_LOW 3
#define NEO_CAMERA_QUALITY_VERY_LOW 4

/* A client handle (> 0). */
typedef int64_t neo_handle;

/* One received, decrypted voice frame. Every pointer is valid only during
 * the on_voice call. */
typedef struct neo_voice_frame {
  uint32_t sender;
  uint8_t context;       /* NEO_CONTEXT_* */
  uint8_t flags;         /* NEO_VOICE_* */
  uint8_t via_stream;    /* 1: came on the fallback stream */
  uint16_t seq;          /* 10 ms units */
  const float *pos;      /* x, y, z, or NULL */
  const uint8_t *opus;   /* one 20 ms Opus packet; empty for a terminator */
  size_t opus_len;
  uint64_t recv_mono_ns; /* CLOCK_UPTIME_RAW (Apple), CLOCK_MONOTONIC (Linux), QPC (Windows) */
} neo_voice_frame;

/* Copied by neo_client_new; ctx must stay valid until neo_client_free
 * returns. on_event runs on one dispatcher thread, in order; on_voice may
 * run on several threads at once. sign gets the bytes to sign and writes 64
 * bytes of r||s to its last argument; it returns 0 on success. */
typedef struct neo_callbacks {
  void *ctx;
  void (*on_event)(void *ctx, int32_t kind, const uint8_t *pb, size_t len);
  void (*on_voice)(void *ctx, const neo_voice_frame *frame);
  int32_t (*sign)(void *ctx, const uint8_t *msg, size_t len, uint8_t *sig_out);
} neo_callbacks;

/* One received camera frame, or a reset (reset = 1, no data). Every
 * pointer is valid only during the on_camera_frame call. */
typedef struct neo_video_frame {
  uint32_t sender;
  uint32_t share_id;
  uint8_t layer;
  uint8_t keyframe;
  uint8_t temporal;
  uint8_t reset;
  uint16_t width;
  uint16_t height;
  int64_t timestamp_us;     /* monotonic per sender */
  uint64_t present_mono_ns; /* 0: show as soon as decoded */
  const uint8_t *data;
  size_t len;
} neo_video_frame;

/* Set size to sizeof(neo_camera_callbacks) so the struct can grow. ctx must
 * stay valid until neo_client_free returns. */
typedef struct neo_camera_callbacks {
  size_t size;
  void *ctx;
  void (*on_camera_frame)(void *ctx, const neo_video_frame *frame);
} neo_camera_callbacks;

/* What to do with one layer of a captured frame. */
typedef struct neo_camera_layer_order {
  uint16_t width;
  uint16_t height;
  uint32_t bitrate;
  uint8_t encode;
  uint8_t keyframe;
  uint8_t paused;
} neo_camera_layer_order;

/* neo_camera_frame's answer for one captured frame. */
typedef struct neo_camera_order {
  uint32_t token;
  uint32_t share_id;
  uint32_t config_gen; /* changed: reconfigure the encoders */
  uint16_t fps;
  uint8_t temporal_layers;
  uint8_t n_layers;
  uint8_t encode;
  neo_camera_layer_order layers[2]; /* NEO_CAMERA_MAX_LAYERS */
} neo_camera_order;

/* "libneo <version> (protocol 2, Rust <os>/<arch>)"; static storage. */
const char *neo_version(void);

/* cfg_pb: libneo.v1.ClientConfig (empty is valid). Returns the handle (> 0)
 * or NEO_EINVAL. The first event is a STATUS in PHASE_IDLE. */
neo_handle neo_client_new(const uint8_t *cfg_pb, size_t cfg_len, const neo_callbacks *cb);

/* Disconnects, waits until no callback is in flight and frees the client. */
int32_t neo_client_free(neo_handle h);

/* opts_pb: libneo.v1.ConnectOptions. Asynchronous. */
int32_t neo_connect(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

int32_t neo_disconnect(neo_handle h);

/* In PHASE_RECONNECTING: start the next attempt now. NEO_ESTATE otherwise. */
int32_t neo_retry_now(neo_handle h);

/* One neo.v1.ClientMessage on the control stream; returns its request id. */
int64_t neo_send(neo_handle h, const uint8_t *client_msg_pb, size_t len);

/* Seals one 20 ms Opus frame and queues it. pos is non-null exactly when
 * flags has NEO_VOICE_POSITIONAL. Call from one TX thread, never from a
 * real-time audio thread. */
int32_t neo_send_voice(neo_handle h,
                       uint8_t target,
                       uint16_t seq,
                       uint8_t flags,
                       const float *pos,
                       const uint8_t *opus,
                       size_t opus_len);

/* hash points at 32 bytes. Returns a transfer id (> 0). */
int64_t neo_blob_get(neo_handle h, const uint8_t *hash);

/* put_pb: libneo.v1.BlobPut. Returns a transfer id (> 0). */
int64_t neo_blob_put(neo_handle h,
                     const uint8_t *put_pb,
                     size_t put_len,
                     const uint8_t *bytes,
                     size_t bytes_len);

int32_t neo_blob_cancel(neo_handle h, int64_t transfer_id);

/* NEO_LOG_DEBUG through NEO_LOG_ERROR. */
int32_t neo_set_log_level(neo_handle h, int32_t level);

/* For tests: a LOG event "echo: <text>". */
int32_t neo_debug_echo(neo_handle h, const char *text);

/* Before neo_connect; NULL unregisters. NEO_ESTATE while a connection runs. */
int32_t neo_camera_set_callbacks(neo_handle h, const neo_camera_callbacks *cb);

/* opts_pb: libneo.v1.CameraStartOptions. */
int32_t neo_camera_start(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

int32_t neo_camera_replace(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

/* NEO_CAMERA_QUALITY_* */
int32_t neo_camera_set_quality(neo_handle h, int32_t quality);

int32_t neo_camera_stop(neo_handle h);

/* Returns a frame token (> 0), 0 to skip the frame, or an error. */
int64_t neo_camera_frame(neo_handle h, uint64_t capture_mono_ns, neo_camera_order *out);

/* flags: NEO_CAMERA_*; temporal: the frame's temporal layer id. */
int32_t neo_camera_submit(neo_handle h,
                          uint32_t token,
                          uint8_t layer,
                          uint8_t flags,
                          uint8_t temporal,
                          const uint8_t *data,
                          size_t len);

/* set_pb: libneo.v1.CameraWatchSet, the whole wanted set. */
int32_t neo_camera_watch(neo_handle h, const uint8_t *set_pb, size_t set_len);

int32_t neo_camera_decoder_reset(neo_handle h, uint32_t session);

#ifdef __cplusplus
}  /* extern "C" */
#endif

#endif /* LIBNEO_H */
