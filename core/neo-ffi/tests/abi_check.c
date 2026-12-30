/*
 * The C side of the libneo ABI, compiled against core/neo-ffi/include/libneo.h
 * and linked with the Rust library (core/neo-ffi/scripts/abi-check.sh, and
 * dotnet/scripts/native.sh on the host it builds for):
 *
 *   - every prototype of the header links;
 *   - the constants and struct layouts are what the Swift and C# bindings
 *     copy (dotnet/src/Neo.Native/LibNeo*.cs, macos/Sources/NeoKit);
 *   - a client that is not connected answers as docs/libneo.md says.
 *
 * Exits 0 and prints "abi_check: ok" when everything holds.
 */
/* nanosleep is POSIX: glibc declares it under -std=c11 only with this. */
#define _POSIX_C_SOURCE 200809L

#include "libneo.h"

#include <stdatomic.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define STATIC_EQ(a, b) _Static_assert((a) == (b), #a " == " #b)

/* Constants: the values of libneo.v1 and of the C# bindings. */
STATIC_EQ(NEO_OK, 0);
STATIC_EQ(NEO_EINVAL, -1);
STATIC_EQ(NEO_EBADHANDLE, -2);
STATIC_EQ(NEO_ENOTIMPL, -3);
STATIC_EQ(NEO_EWAIT, -4);
STATIC_EQ(NEO_ENOTSYNCED, -5);
STATIC_EQ(NEO_ESTATE, -6);
STATIC_EQ(NEO_EPANIC, -7);
STATIC_EQ(NEO_ECLOSED, -8);
STATIC_EQ(NEO_EVENT_STATUS, 1);
STATIC_EQ(NEO_EVENT_SERVER_MESSAGE, 2);
STATIC_EQ(NEO_EVENT_STATS, 3);
STATIC_EQ(NEO_EVENT_BLOB, 4);
STATIC_EQ(NEO_EVENT_LOG, 5);
STATIC_EQ(NEO_EVENT_CAMERA, 6);
STATIC_EQ(NEO_LOG_DEBUG, 1);
STATIC_EQ(NEO_LOG_ERROR, 4);
STATIC_EQ(NEO_VOICE_TERMINATOR, 1);
STATIC_EQ(NEO_VOICE_POSITIONAL, 2);
STATIC_EQ(NEO_TARGET_LOOPBACK, 31);
STATIC_EQ(NEO_CONTEXT_LOOPBACK, 31);
STATIC_EQ(NEO_CAMERA_KEYFRAME, 1);
STATIC_EQ(NEO_CAMERA_SKIPPED, 2);
STATIC_EQ(NEO_CAMERA_FAILED, 4);
STATIC_EQ(NEO_CAMERA_MAX_LAYERS, 2);
STATIC_EQ(NEO_CAMERA_MAX_WATCHED, 25);
STATIC_EQ(NEO_CAMERA_QUALITY_VERY_LOW, 4);

/* Layouts. The pointer-free structs are the same everywhere. */
STATIC_EQ(sizeof(neo_handle), 8);
STATIC_EQ(sizeof(neo_camera_layer_order), 12);
STATIC_EQ(offsetof(neo_camera_layer_order, bitrate), 4);
STATIC_EQ(offsetof(neo_camera_layer_order, encode), 8);
STATIC_EQ(sizeof(neo_camera_order), 44);
STATIC_EQ(offsetof(neo_camera_order, fps), 12);
STATIC_EQ(offsetof(neo_camera_order, temporal_layers), 14);
STATIC_EQ(offsetof(neo_camera_order, n_layers), 15);
STATIC_EQ(offsetof(neo_camera_order, encode), 16);
STATIC_EQ(offsetof(neo_camera_order, layers), 20);
STATIC_EQ(offsetof(neo_voice_frame, seq), 8);
STATIC_EQ(offsetof(neo_video_frame, width), 12);
STATIC_EQ(offsetof(neo_video_frame, timestamp_us), 16);
STATIC_EQ(offsetof(neo_video_frame, present_mono_ns), 24);
#if UINTPTR_MAX == 0xffffffffffffffffu
STATIC_EQ(offsetof(neo_voice_frame, pos), 16);
STATIC_EQ(offsetof(neo_voice_frame, opus), 24);
STATIC_EQ(offsetof(neo_voice_frame, opus_len), 32);
STATIC_EQ(offsetof(neo_voice_frame, recv_mono_ns), 40);
STATIC_EQ(sizeof(neo_voice_frame), 48);
STATIC_EQ(sizeof(neo_callbacks), 32);
STATIC_EQ(offsetof(neo_callbacks, sign), 24);
STATIC_EQ(offsetof(neo_video_frame, data), 32);
STATIC_EQ(offsetof(neo_video_frame, len), 40);
STATIC_EQ(sizeof(neo_video_frame), 48);
STATIC_EQ(sizeof(neo_camera_callbacks), 24);
STATIC_EQ(offsetof(neo_camera_callbacks, on_camera_frame), 16);
#endif

/* Every prototype, by its exact type: a changed signature fails to compile,
 * a missing export fails to link. */
static const char *(*const p_version)(void) = neo_version;
static neo_handle (*const p_client_new)(const uint8_t *, size_t, const neo_callbacks *) = neo_client_new;
static int32_t (*const p_client_free)(neo_handle) = neo_client_free;
static int32_t (*const p_connect)(neo_handle, const uint8_t *, size_t) = neo_connect;
static int32_t (*const p_disconnect)(neo_handle) = neo_disconnect;
static int32_t (*const p_retry_now)(neo_handle) = neo_retry_now;
static int64_t (*const p_send)(neo_handle, const uint8_t *, size_t) = neo_send;
static int32_t (*const p_send_voice)(neo_handle, uint8_t, uint16_t, uint8_t, const float *, const uint8_t *,
                                     size_t) = neo_send_voice;
static int64_t (*const p_blob_get)(neo_handle, const uint8_t *) = neo_blob_get;
static int64_t (*const p_blob_put)(neo_handle, const uint8_t *, size_t, const uint8_t *, size_t) = neo_blob_put;
static int32_t (*const p_blob_cancel)(neo_handle, int64_t) = neo_blob_cancel;
static int32_t (*const p_set_log_level)(neo_handle, int32_t) = neo_set_log_level;
static int32_t (*const p_debug_echo)(neo_handle, const char *) = neo_debug_echo;
static int32_t (*const p_camera_set_callbacks)(neo_handle, const neo_camera_callbacks *) = neo_camera_set_callbacks;
static int32_t (*const p_camera_start)(neo_handle, const uint8_t *, size_t) = neo_camera_start;
static int32_t (*const p_camera_replace)(neo_handle, const uint8_t *, size_t) = neo_camera_replace;
static int32_t (*const p_camera_set_quality)(neo_handle, int32_t) = neo_camera_set_quality;
static int32_t (*const p_camera_stop)(neo_handle) = neo_camera_stop;
static int64_t (*const p_camera_frame)(neo_handle, uint64_t, neo_camera_order *) = neo_camera_frame;
static int32_t (*const p_camera_submit)(neo_handle, uint32_t, uint8_t, uint8_t, uint8_t, const uint8_t *,
                                        size_t) = neo_camera_submit;
static int32_t (*const p_camera_watch)(neo_handle, const uint8_t *, size_t) = neo_camera_watch;
static int32_t (*const p_camera_decoder_reset)(neo_handle, uint32_t) = neo_camera_decoder_reset;

static int failures;

#define EXPECT(name, got, want)                                                                  \
	do {                                                                                         \
		long long g_ = (long long)(got), w_ = (long long)(want);                                 \
		if (g_ != w_) {                                                                          \
			fprintf(stderr, "abi_check: %s: got %lld, want %lld\n", (name), g_, w_);             \
			failures++;                                                                          \
		}                                                                                        \
	} while (0)

static atomic_int status_events, log_events, other_events;

static void on_event(void *ctx, int32_t kind, const uint8_t *pb, size_t len) {
	(void)pb;
	(void)len;
	if (ctx != (void *)&status_events) other_events++;
	if (kind == NEO_EVENT_STATUS)
		status_events++;
	else if (kind == NEO_EVENT_LOG)
		log_events++;
}

static void on_voice(void *ctx, const neo_voice_frame *frame) {
	(void)ctx;
	(void)frame;
}

static int32_t sign(void *ctx, const uint8_t *msg, size_t len, uint8_t *sig) {
	(void)ctx;
	(void)msg;
	(void)len;
	memset(sig, 0, 64);
	return 0;
}

static void on_camera_frame(void *ctx, const neo_video_frame *frame) {
	(void)ctx;
	(void)frame;
}

static int wait_for(atomic_int *counter, int at_least) {
	struct timespec tick = {0, 10 * 1000 * 1000};
	for (int i = 0; i < 300; i++) {
		if (atomic_load(counter) >= at_least) return 1;
		nanosleep(&tick, NULL);
	}
	return 0;
}

int main(void) {
	const char *version = p_version();
	if (version == NULL || strncmp(version, "libneo ", 7) != 0) {
		fprintf(stderr, "abi_check: neo_version: %s\n", version ? version : "(null)");
		failures++;
	}

	/* Arguments the core refuses before it has a client. */
	EXPECT("neo_client_new(NULL cb)", p_client_new(NULL, 0, NULL), NEO_EINVAL);
	neo_callbacks cb = {&status_events, on_event, on_voice, sign};
	static const uint8_t garbage[] = {0xff, 0xff, 0xff};
	EXPECT("neo_client_new(bad config)", p_client_new(garbage, sizeof garbage, &cb), NEO_EINVAL);

	/* A handle nobody has. */
	const neo_handle none = 0x7fffffffffffLL;
	uint8_t hash[32] = {0};
	neo_camera_order order;
	EXPECT("neo_connect(bad handle)", p_connect(none, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_disconnect(bad handle)", p_disconnect(none), NEO_EBADHANDLE);
	EXPECT("neo_retry_now(bad handle)", p_retry_now(none), NEO_EBADHANDLE);
	EXPECT("neo_send(bad handle)", p_send(none, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_send_voice(bad handle)", p_send_voice(none, 0, 0, 0, NULL, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_blob_get(bad handle)", p_blob_get(none, hash), NEO_EBADHANDLE);
	EXPECT("neo_blob_put(bad handle)", p_blob_put(none, NULL, 0, hash, sizeof hash), NEO_EBADHANDLE);
	EXPECT("neo_blob_cancel(bad handle)", p_blob_cancel(none, 1), NEO_EBADHANDLE);
	EXPECT("neo_set_log_level(bad handle)", p_set_log_level(none, NEO_LOG_INFO), NEO_EBADHANDLE);
	EXPECT("neo_debug_echo(bad handle)", p_debug_echo(none, "x"), NEO_EBADHANDLE);
	EXPECT("neo_camera_set_callbacks(bad handle)", p_camera_set_callbacks(none, NULL), NEO_EBADHANDLE);
	EXPECT("neo_camera_start(bad handle)", p_camera_start(none, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_camera_replace(bad handle)", p_camera_replace(none, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_camera_set_quality(bad handle)", p_camera_set_quality(none, 0), NEO_EBADHANDLE);
	EXPECT("neo_camera_stop(bad handle)", p_camera_stop(none), NEO_EBADHANDLE);
	EXPECT("neo_camera_frame(bad handle)", p_camera_frame(none, 1, &order), NEO_EBADHANDLE);
	EXPECT("neo_camera_submit(bad handle)", p_camera_submit(none, 1, 0, 0, 0, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_camera_watch(bad handle)", p_camera_watch(none, NULL, 0), NEO_EBADHANDLE);
	EXPECT("neo_camera_decoder_reset(bad handle)", p_camera_decoder_reset(none, 1), NEO_EBADHANDLE);
	EXPECT("neo_client_free(bad handle)", p_client_free(none), NEO_EBADHANDLE);

	/* A client with an empty config, never connected. */
	neo_handle h = p_client_new(NULL, 0, &cb);
	if (h <= 0) {
		fprintf(stderr, "abi_check: neo_client_new: %lld\n", (long long)h);
		return 1;
	}
	if (!wait_for(&status_events, 1)) {
		fprintf(stderr, "abi_check: no STATUS event after neo_client_new\n");
		failures++;
	}
	EXPECT("neo_set_log_level(0)", p_set_log_level(h, 0), NEO_EINVAL);
	EXPECT("neo_set_log_level(5)", p_set_log_level(h, 5), NEO_EINVAL);
	EXPECT("neo_set_log_level(DEBUG)", p_set_log_level(h, NEO_LOG_DEBUG), NEO_OK);
	EXPECT("neo_debug_echo(NULL)", p_debug_echo(h, NULL), NEO_EINVAL);
	EXPECT("neo_debug_echo", p_debug_echo(h, "abi"), NEO_OK);
	if (!wait_for(&log_events, 1)) {
		fprintf(stderr, "abi_check: no LOG event after neo_debug_echo\n");
		failures++;
	}
	EXPECT("neo_retry_now(idle)", p_retry_now(h), NEO_ESTATE);
	EXPECT("neo_send_voice(idle)", p_send_voice(h, NEO_TARGET_CHANNEL, 0, 0, NULL, hash, 4), NEO_ENOTSYNCED);
	EXPECT("neo_blob_get(idle)", p_blob_get(h, hash), NEO_ESTATE);
	EXPECT("neo_blob_get(NULL)", p_blob_get(h, NULL), NEO_EINVAL);
	EXPECT("neo_blob_cancel(0)", p_blob_cancel(h, 0), NEO_EINVAL);
	EXPECT("neo_camera_frame(NULL order)", p_camera_frame(h, 1, NULL), NEO_EINVAL);
	neo_camera_callbacks small = {sizeof(neo_camera_callbacks) - 1, NULL, on_camera_frame};
	EXPECT("neo_camera_set_callbacks(short size)", p_camera_set_callbacks(h, &small), NEO_EINVAL);
	neo_camera_callbacks camera = {sizeof(neo_camera_callbacks), NULL, on_camera_frame};
	EXPECT("neo_camera_set_callbacks", p_camera_set_callbacks(h, &camera), NEO_OK);
	EXPECT("neo_camera_set_callbacks(NULL)", p_camera_set_callbacks(h, NULL), NEO_OK);
	EXPECT("neo_disconnect(idle)", p_disconnect(h), NEO_OK);
	EXPECT("neo_client_free", p_client_free(h), NEO_OK);
	EXPECT("neo_client_free(again)", p_client_free(h), NEO_EBADHANDLE);
	EXPECT("neo_connect(freed)", p_connect(h, NULL, 0), NEO_EBADHANDLE);
	EXPECT("events with another ctx", other_events, 0);

	if (failures) {
		fprintf(stderr, "abi_check: %d failure(s)\n", failures);
		return 1;
	}
	printf("abi_check: ok (%s)\n", version);
	return 0;
}
