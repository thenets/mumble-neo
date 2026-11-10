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

#endif /* LIBNEO_TYPES_ONLY */

#ifdef __cplusplus
}
#endif

#endif /* LIBNEO_H */
