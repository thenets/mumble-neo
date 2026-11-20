/*
 * libneo: mumble-neo's protocol core (Go) as a C library, for the native
 * macOS client. Hand-written; the build (macos/scripts/libneo.sh) puts this
 * file and module.modulemap (module LibNeo) into LibNeo.xcframework instead
 * of the header `go build -buildmode=c-archive` generates.
 *
 * Payloads are protobuf messages of proto/libneo/v1/libneo.proto (package
 * libneo.v1) and proto/neo/v1/neo.proto (neo.v1); every buffer is a pointer
 * and a length.
 *
 * Rules:
 *   - Go copies every input buffer before the call returns.
 *   - A buffer passed to a callback is valid only during that call.
 *   - on_event is called from one dispatcher thread per client, in order,
 *     through a bounded queue of 4096 events. STATUS, SERVER_MESSAGE and the
 *     last BLOB event of a transfer are never dropped (the network waits
 *     for room); STATS, LOG and BLOB progress are dropped when it is full,
 *     and a LOG event reports the count once the queue drains.
 *   - on_voice may be called concurrently from several threads.
 *   - on_camera_frame (neo_camera_callbacks) runs on one thread per watched
 *     sender: frames of one sender in order, of several concurrently.
 *   - sign is called from a Go thread twice per connection attempt (the
 *     handshake transcript, then the E2EE agreement key); it must answer
 *     without waiting on the UI.
 *
 * docs/libneo.md documents every function, event and payload in full.
 *   - No callback may block, and none may call back into libneo (in
 *     particular never neo_client_free from inside a callback).
 *   - Go holds no lock while calling back.
 *   - Never call libneo from a real-time (Core Audio) thread.
 *   - A Go panic behind any function is recovered: the call returns
 *     NEO_EPANIC and the client gets a LOG event with the stack.
 *   - neo_client_free waits until no callback is in flight; after it returns
 *     no callback for that client runs again, so ctx may be released.
 */
#ifndef LIBNEO_H
#define LIBNEO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* A client handle: > 0 when valid. Functions that create something return
 * the new id (> 0) or a negative NEO_E* code. */
typedef int64_t neo_handle;

/* ---- result codes (server/internal/libneo/codes.go) ---------------------- */

enum {
	NEO_OK = 0,
	/* A null pointer, a bad length, or a buffer that does not parse as the
	 * expected protobuf message. */
	NEO_EINVAL = -1,
	/* No live client has this handle. */
	NEO_EBADHANDLE = -2,
	/* Reserved (Phase 0 stubs): no function returns it any more. */
	NEO_ENOTIMPL = -3,
	/* Dropped, not sent: neo_send_voice when the transport (or E2EE, just
	 * after a rekey) cannot take the frame now -- carry on with the next
	 * frame; neo_send when the control queue is full. */
	NEO_EWAIT = -4,
	/* No session yet (before ServerSync), or E2EE has no sender key. */
	NEO_ENOTSYNCED = -5,
	/* The call does not fit the client's state: neo_send / neo_blob_* while
	 * not connected, neo_retry_now while not waiting to reconnect. */
	NEO_ESTATE = -6,
	/* The core panicked; a LOG event has the details. */
	NEO_EPANIC = -7,
	/* The client is being freed. */
	NEO_ECLOSED = -8,
};

/* ---- events (libneo.v1.EventKind) ---------------------------------------- */

enum {
	/* libneo.v1.Status */
	NEO_EVENT_STATUS = 1,
	/* neo.v1.ServerMessage, raw */
	NEO_EVENT_SERVER_MESSAGE = 2,
	/* libneo.v1.Stats, once a second while connected */
	NEO_EVENT_STATS = 3,
	/* libneo.v1.BlobEvent */
	NEO_EVENT_BLOB = 4,
	/* libneo.v1.Log */
	NEO_EVENT_LOG = 5,
	/* libneo.v1.CameraEvent (never dropped) */
	NEO_EVENT_CAMERA = 6,
};

/* ---- log levels (libneo.v1.LogLevel) -------------------------------------- */

enum {
	NEO_LOG_DEBUG = 1,
	NEO_LOG_INFO = 2,
	NEO_LOG_WARN = 3,
	NEO_LOG_ERROR = 4,
};

/* ---- voice ------------------------------------------------------------------ */

/* Voice frame flags: the T and P bits of a voice datagram (docs/protocol.md
 * section 5). */
enum {
	/* Last frame of a talk spurt; the Opus payload is empty. */
	NEO_VOICE_TERMINATOR = 0x1,
	/* A position (x right, y up, z forward, metres) comes with the frame. */
	NEO_VOICE_POSITIONAL = 0x2,
};

/* Voice targets for neo_send_voice: 0 your channel, 1..30 a VoiceTargetSet
 * id, 31 loopback. */
enum {
	NEO_TARGET_CHANNEL = 0,
	NEO_TARGET_LOOPBACK = 31,
};

/* Why a received frame is heard (neo_voice_frame.context). */
enum {
	NEO_CONTEXT_NORMAL = 0,
	NEO_CONTEXT_SHOUT = 1,
	NEO_CONTEXT_WHISPER = 2,
	NEO_CONTEXT_LISTEN = 3,
	NEO_CONTEXT_LOOPBACK = 31,
};

/* One received, decrypted voice frame. Every pointer is valid only during
 * the on_voice call. */
typedef struct neo_voice_frame {
	/* The sender's session id. */
	uint32_t sender;
	/* NEO_CONTEXT_*. */
	uint8_t context;
	/* NEO_VOICE_TERMINATOR | NEO_VOICE_POSITIONAL. */
	uint8_t flags;
	/* 1 when it came on the reliable fallback stream, 0 as a datagram. */
	uint8_t via_stream;
	/* Sequence number in 10 ms units (+2 per 20 ms frame, wraps at 16 bits). */
	uint16_t seq;
	/* x, y, z when flags has NEO_VOICE_POSITIONAL, else NULL. */
	const float *pos;
	/* One 20 ms Opus packet; empty for a terminator. */
	const uint8_t *opus;
	size_t opus_len;
	/* Monotonic receive time (CLOCK_UPTIME_RAW-style; compare only with
	 * other recv_mono_ns values). */
	uint64_t recv_mono_ns;
} neo_voice_frame;

/* ---- callbacks ---------------------------------------------------------- */

typedef struct neo_callbacks {
	/* Passed back to every callback unchanged. */
	void *ctx;
	/* kind is NEO_EVENT_*, pb/len the message for it. */
	void (*on_event)(void *ctx, int32_t kind, const uint8_t *pb, size_t len);
	/* One received voice frame; may run concurrently on several threads. */
	void (*on_voice)(void *ctx, const neo_voice_frame *frame);
	/* Sign msg with the identity key (ECDSA P-256 over SHA-256) and write
	 * the 64-byte r||s signature (P1363, CryptoKit's rawRepresentation) to
	 * out_sig. Return 0 on success, non-zero to fail the connection. */
	int32_t (*sign)(void *ctx, const uint8_t *msg, size_t len, uint8_t out_sig[64]);
} neo_callbacks;

/* ---- camera video ----------------------------------------------------------
 *
 * docs/libneo.md, "Camera video", is the full contract. In short: the host
 * owns the camera device, the VP9 encoder(s) and decoder(s) and drawing;
 * the core owns camera-v1, CameraStart / CameraStop / CameraWatch (neo_send
 * refuses them), the web client's send policy (presets, the adaptation
 * ladder, the server's bucket, keyframes, one GOP per 0x05 stream), the
 * viewer side (the wanted set, caps, validation, ordering, presentation
 * times), stats and the relay path.
 *
 * Send loop, per captured frame (any thread, one at a time):
 *   tok = neo_camera_frame(h, capture_mono_ns, &order)
 *   tok > 0: for each layer i < order.n_layers with layers[i].encode,
 *            encode the frame at layers[i].width x height (a keyframe when
 *            layers[i].keyframe) and call neo_camera_submit(h, tok, i, ...)
 *   tok == 0: skip this frame (the order still carries the configuration)
 *   order.config_gen changed: reconfigure the encoders (bitrate, fps);
 *   a layer's size changed: recreate that encoder (only after a CAMERA
 *   started event).
 *
 * What the host must implement (numbered as in docs/libneo.md):
 *   1. The camera device and its permission; release both on every CAMERA
 *      stopped event.
 *   2. A VP9 profile 0 encoder, L1T3 (temporal_layers 3) or one temporal
 *      layer (temporal_layers 1); two instances for the two layers.
 *   3. Honour each order: encode / keyframe per layer, bitrate and fps on
 *      a new config_gen, paused layers encode nothing.
 *   4. Recreate an encoder when its layer's size changes.
 *   5. One VP9 decoder per watched sender (a CAMERA viewer event starts and
 *      ends it); flush it on a frame with reset set.
 *   6. Present at present_mono_ns (the recv_mono_ns clock; 0: as soon as
 *      decoded); call neo_camera_decoder_reset on a decode error.
 *   7. The local preview is drawn from the capture, mirrored, never round
 *      tripped through the server.
 *   8. After every CONNECTED, send the wanted set again (session ids
 *      change); give each want the tile's size for the Auto cap.
 */

/* neo_camera_submit flags. */
enum {
	/* The encoder output is a keyframe. */
	NEO_CAMERA_KEYFRAME = 0x1,
	/* The encoder produced nothing for this frame (its rate control dropped
	 * it) and its bitstream is intact. */
	NEO_CAMERA_SKIPPED = 0x2,
	/* The encoder failed; the next frame of the layer is ordered as a
	 * keyframe (recreate the encoder). */
	NEO_CAMERA_FAILED = 0x4,
};

enum {
	/* The most layers an order carries (simulcast: the top and half of it). */
	NEO_CAMERA_MAX_LAYERS = 2,
	/* The most cameras watched at once; a longer wanted set is cut. */
	NEO_CAMERA_MAX_WATCHED = 25,
};

/* libneo.v1.CameraQuality, for neo_camera_set_quality. */
enum {
	NEO_CAMERA_QUALITY_AUTO = 0,
	NEO_CAMERA_QUALITY_HIGH = 1,
	NEO_CAMERA_QUALITY_MID = 2,
	NEO_CAMERA_QUALITY_LOW = 3,
	NEO_CAMERA_QUALITY_VERY_LOW = 4,
};

/* One received camera frame (or a reset). Every pointer is valid only during
 * the on_camera_frame call. */
typedef struct neo_video_frame {
	/* The sender's session id and its camera's share id. */
	uint32_t sender;
	uint32_t share_id;
	/* The layer it belongs to (an index into CameraInfo.layers). */
	uint8_t layer;
	/* 1 for a keyframe. */
	uint8_t keyframe;
	/* Its temporal layer id. */
	uint8_t temporal;
	/* 1: drop what is queued in this sender's decoder; the next frame is a
	 * keyframe. No data. */
	uint8_t reset;
	/* The coded size of its layer (a layer switch changes it at a keyframe). */
	uint16_t width;
	uint16_t height;
	/* Its place on this sender's media timeline, microseconds (monotonic
	 * across GOPs and layers). */
	int64_t timestamp_us;
	/* When to show it, on the recv_mono_ns clock; 0: as soon as decoded
	 * (cameras below 15 fps). */
	uint64_t present_mono_ns;
	/* One VP9 frame (a superframe for L1T3 is one frame). */
	const uint8_t *data;
	size_t len;
} neo_video_frame;

/* The camera callbacks, apart from neo_callbacks so that struct keeps its
 * layout. size first, so it can grow: set it to sizeof(neo_camera_callbacks). */
typedef struct neo_camera_callbacks {
	size_t size;
	/* Passed back unchanged; may differ from neo_callbacks.ctx. Must stay
	 * valid until neo_client_free returns. */
	void *ctx;
	/* One received frame or reset. Runs on one thread per sender (in order
	 * per sender, concurrently across senders). Must not block: frames that
	 * pile up are dropped a GOP at a time (a reset follows). */
	void (*on_camera_frame)(void *ctx, const neo_video_frame *frame);
} neo_camera_callbacks;

/* One layer of an order. */
typedef struct neo_camera_layer_order {
	uint16_t width;
	uint16_t height;
	/* What to configure this layer's encoder with now (bits/s). */
	uint32_t bitrate;
	/* Encode this frame on this layer; as a keyframe. */
	uint8_t encode;
	uint8_t keyframe;
	/* Nothing is encoded on it until it resumes (with a keyframe). */
	uint8_t paused;
} neo_camera_layer_order;

/* What neo_camera_frame decides for one captured frame. */
typedef struct neo_camera_order {
	/* The frame token for neo_camera_submit (0: nothing to encode). */
	uint32_t token;
	uint32_t share_id;
	/* Moves on whenever a bitrate or the frame rate changed: reconfigure. */
	uint32_t config_gen;
	/* The frame rate to configure the encoders with. */
	uint16_t fps;
	/* 1 or 3: what was declared (the host's temporal_layers). */
	uint8_t temporal_layers;
	/* Valid entries in layers (0 while a restart waits for the server). */
	uint8_t n_layers;
	/* How many layers encode this frame. */
	uint8_t encode;
	neo_camera_layer_order layers[NEO_CAMERA_MAX_LAYERS];
} neo_camera_order;

/* ---- functions ---------------------------------------------------------- */

/* cgo writes its own prototypes for the Go exports (without const), so the
 * Go side includes this header with LIBNEO_TYPES_ONLY defined.
 * server/cmd/libneo/testdata/abi_check.c links these against the archive. */
#ifndef LIBNEO_TYPES_ONLY

/* "libneo <version> (protocol 2, go<version> <os>/<arch>)". Static storage;
 * never free it. */
const char *neo_version(void);

/* Create a client from a libneo.v1.ClientConfig. The callbacks struct is
 * copied; ctx must stay valid until neo_client_free returns. The first event
 * is a Status in PHASE_IDLE. Returns the handle (> 0) or NEO_EINVAL. */
neo_handle neo_client_new(const uint8_t *cfg_pb, size_t cfg_len, const neo_callbacks *cb);

/* Connect with a libneo.v1.ConnectOptions. Asynchronous: progress arrives as
 * STATUS events (CONNECTING, HANDSHAKING, SYNCING, CONNECTED). A failure
 * before the first CONNECTED ends in FAILED; after it the core reconnects
 * (RECONNECTING) until neo_disconnect or a fatal close. Calling it again
 * stops the current connection and starts over with the new options.
 * NEO_EINVAL: no address, a pin that is not 32 bytes, or
 * ClientConfig.identity_spki that is not a P-256 SPKI. */
int32_t neo_connect(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

/* Close the session and stop reconnecting. A Status PHASE_IDLE follows
 * unless the client was idle already. Always NEO_OK. */
int32_t neo_disconnect(neo_handle h);

/* Skip the wait before the next reconnect attempt (call it when the network
 * comes back). NEO_ESTATE when not in PHASE_RECONNECTING. */
int32_t neo_retry_now(neo_handle h);

/* Disconnect, wait for in-flight callbacks, and free the client. The handle
 * is invalid afterwards. Never call it from a callback. */
int32_t neo_client_free(neo_handle h);

/* Send a neo.v1.ClientMessage on the control stream. The core assigns the
 * request id (its `req` field is overwritten) and returns it (> 0); the reply
 * comes as a SERVER_MESSAGE event with the same req. Negative: NEO_EINVAL
 * (not a ClientMessage with a body, or Hello / Authenticate), NEO_ESTATE (not
 * connected), NEO_EWAIT (control queue full; not sent). A VoiceTargetSet
 * also moves that target's E2EE audience at once. */
int64_t neo_send(neo_handle h, const uint8_t *client_msg_pb, size_t len);

/* Seal and send one 20 ms Opus frame (one packet; peers drop anything else
 * after decrypting). target: NEO_TARGET_* or 1..30. seq in 10 ms units.
 * pos: 3 floats when flags has NEO_VOICE_POSITIONAL, else NULL. Never
 * blocks on the network. Returns NEO_OK, NEO_EWAIT (dropped),
 * NEO_ENOTSYNCED (no session yet) or NEO_EINVAL. */
int32_t neo_send_voice(neo_handle h, uint8_t target, uint16_t seq, uint8_t flags,
		       const float *pos, const uint8_t *opus, size_t opus_len);

/* Fetch the blob with this SHA-256. Returns the transfer id (> 0) that its
 * BLOB events carry (header, progress, then done with the bytes or error),
 * NEO_ESTATE when not connected. At most 4 transfers run at once. */
int64_t neo_blob_get(neo_handle h, const uint8_t hash[32]);

/* Upload bytes with the metadata in a libneo.v1.BlobPut. Returns the
 * transfer id (> 0; BLOB events: progress, then done with the hash or
 * error), NEO_EINVAL (no bytes) or NEO_ESTATE (not connected). */
int64_t neo_blob_put(neo_handle h, const uint8_t *put_pb, size_t put_len,
		     const uint8_t *bytes, size_t bytes_len);

/* Cancel a transfer; its last BLOB event is an error with cancelled set.
 * NEO_EINVAL for an unknown or finished transfer. */
int32_t neo_blob_cancel(neo_handle h, int64_t transfer_id);

/* The lowest NEO_LOG_* level of LOG events this client delivers (default
 * NEO_LOG_INFO, or ClientConfig.log_level). */
int32_t neo_set_log_level(neo_handle h, int32_t level);

/* Test-only: queue a LOG event "echo: <text>" (whatever the log level), to
 * see a round trip through the dispatcher. text is NUL-terminated UTF-8. */
int32_t neo_debug_echo(neo_handle h, const char *text);

/* ---- camera video (see "camera video" above) ----------------------------- */

/* Register the camera callbacks (copied; NULL unregisters). Only while no
 * connection runs (before neo_connect, or after neo_disconnect): camera-v1
 * is announced only with these registered and ClientConfig.camera set.
 * NEO_ESTATE while connected, NEO_EINVAL for a size too small. */
int32_t neo_camera_set_callbacks(neo_handle h, const neo_camera_callbacks *cb);

/* Turn the camera on with a libneo.v1.CameraStartOptions (the capture's
 * size and fps, the preset, the encoder's temporal layers). A CAMERA
 * started event follows the server's CameraStarted (or a stopped event with
 * the refusal). Calling it while on is neo_camera_replace. NEO_ESTATE when
 * not connected with camera-v1 or cameras are off on the server,
 * NEO_EINVAL for bad options. */
int32_t neo_camera_start(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

/* Start again with another capture (a new device or size): the top of the
 * new ladder, a new share id; viewers keep watching. NEO_ESTATE when off. */
int32_t neo_camera_replace(neo_handle h, const uint8_t *opts_pb, size_t opts_len);

/* Change the send preset (NEO_CAMERA_QUALITY_*) while on: starts again at
 * the top of the new ladder. */
int32_t neo_camera_set_quality(neo_handle h, int32_t quality);

/* Turn the camera off (a stopped event, reason LOCAL, follows; it may be
 * dropped when the event queue is full). NEO_OK also when off. */
int32_t neo_camera_stop(neo_handle h);

/* Decide about one captured frame (capture_mono_ns on the recv_mono_ns
 * clock, 0: now). Returns the token (> 0) when some layer encodes it, 0 to
 * skip it, NEO_ESTATE when the camera is off. *out is filled either way
 * (n_layers 0 while a restart waits). Never blocks. */
int64_t neo_camera_frame(neo_handle h, uint64_t capture_mono_ns, neo_camera_order *out);

/* Hand over one encoded frame of order token on layer. flags:
 * NEO_CAMERA_*; temporal: the frame's temporal layer id (0 on a keyframe).
 * NEO_OK (framed, or the skip / failure noted), NEO_EWAIT (dropped: a token
 * from before a restart or older than a second, a paused layer, a failed
 * stream), NEO_EINVAL (fails VP9 validation; the next frame of that layer
 * is a keyframe), NEO_ESTATE (off). Never blocks. */
int32_t neo_camera_submit(neo_handle h, uint32_t token, uint8_t layer, uint8_t flags, uint8_t temporal,
			  const uint8_t *data, size_t len);

/* Replace the wanted set with a libneo.v1.CameraWatchSet (whole set, each
 * camera with its preset and tile size, or an explicit cap). Send it again
 * after every CONNECTED. NEO_ESTATE when not connected with camera-v1. */
int32_t neo_camera_watch(neo_handle h, const uint8_t *set_pb, size_t set_len);

/* The decoder of session's camera failed: the current GOP is given up and
 * frames resume at the next keyframe, after a reset. NEO_EINVAL when that
 * camera is not being watched. */
int32_t neo_camera_decoder_reset(neo_handle h, uint32_t session);

#endif /* LIBNEO_TYPES_ONLY */

#ifdef __cplusplus
}
#endif

#endif /* LIBNEO_H */
