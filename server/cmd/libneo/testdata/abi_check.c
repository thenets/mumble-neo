/*
 * A C smoke test of the libneo archive (macos/scripts/libneo.sh builds and
 * runs it after every build): it compiles against the hand-written
 * libneo.h, so every prototype there must resolve to a Go export of the
 * archive when linked, and it drives the implemented part of the ABI:
 * version, new, the echo through the dispatcher, the disconnected answers
 * of the rest, and free. (smoke.c, run by smoke_test.go, connects for real.)
 *
 * In testdata/ so the go tool never compiles it into the package. It also
 * runs on Linux (TestCABICheck in smoke_test.go).
 */
#define _GNU_SOURCE /* memmem on glibc */
#include <pthread.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "libneo.h"

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static int status_events, echo_seen;

static void on_event(void *ctx, int32_t kind, const uint8_t *pb, size_t len) {
	(void)ctx;
	pthread_mutex_lock(&mu);
	if (kind == NEO_EVENT_STATUS) status_events++;
	/* A Log message is field 2 (a length-delimited string); look for the text
	 * rather than parse protobuf here. */
	if (kind == NEO_EVENT_LOG && len >= 10 && memmem(pb, len, "echo: from C", 12) != NULL) echo_seen = 1;
	pthread_cond_broadcast(&cv);
	pthread_mutex_unlock(&mu);
}

static void on_voice(void *ctx, const neo_voice_frame *f) { (void)ctx; (void)f; }

static int32_t sign(void *ctx, const uint8_t *msg, size_t len, uint8_t out_sig[64]) {
	(void)ctx; (void)msg; (void)len;
	memset(out_sig, 0, 64);
	return 0;
}

static void on_camera_frame(void *ctx, const neo_video_frame *f) { (void)ctx; (void)f; }

/* The layouts the .NET P/Invoke structs (dotnet/src/Neo.Native/LibNeo.cs)
 * and Swift copy: the old structs must never move, the camera ones are
 * checked so a change is deliberate. */
#if UINTPTR_MAX == 0xffffffffffffffffu
_Static_assert(sizeof(neo_voice_frame) == 48, "neo_voice_frame layout");
_Static_assert(offsetof(neo_voice_frame, seq) == 8, "neo_voice_frame.seq");
_Static_assert(offsetof(neo_voice_frame, pos) == 16, "neo_voice_frame.pos");
_Static_assert(offsetof(neo_voice_frame, recv_mono_ns) == 40, "neo_voice_frame.recv_mono_ns");
_Static_assert(sizeof(neo_callbacks) == 32, "neo_callbacks layout");
_Static_assert(sizeof(neo_video_frame) == 48, "neo_video_frame layout");
_Static_assert(offsetof(neo_video_frame, width) == 12, "neo_video_frame.width");
_Static_assert(offsetof(neo_video_frame, timestamp_us) == 16, "neo_video_frame.timestamp_us");
_Static_assert(offsetof(neo_video_frame, present_mono_ns) == 24, "neo_video_frame.present_mono_ns");
_Static_assert(offsetof(neo_video_frame, data) == 32, "neo_video_frame.data");
_Static_assert(offsetof(neo_video_frame, len) == 40, "neo_video_frame.len");
_Static_assert(sizeof(neo_camera_callbacks) == 24, "neo_camera_callbacks layout");
_Static_assert(offsetof(neo_camera_callbacks, on_camera_frame) == 16, "neo_camera_callbacks.on_camera_frame");
#endif
_Static_assert(sizeof(neo_camera_layer_order) == 12, "neo_camera_layer_order layout");
_Static_assert(offsetof(neo_camera_layer_order, encode) == 8, "neo_camera_layer_order.encode");
_Static_assert(sizeof(neo_camera_order) == 44, "neo_camera_order layout");
_Static_assert(offsetof(neo_camera_order, fps) == 12, "neo_camera_order.fps");
_Static_assert(offsetof(neo_camera_order, encode) == 16, "neo_camera_order.encode");
_Static_assert(offsetof(neo_camera_order, layers) == 20, "neo_camera_order.layers");

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "abi_check: FAILED: %s (line %d)\n", #cond, __LINE__); return 1; } } while (0)

int main(void) {
	const char *v = neo_version();
	CHECK(v != NULL && strncmp(v, "libneo ", 7) == 0);

	neo_callbacks cb = {.ctx = NULL, .on_event = on_event, .on_voice = on_voice, .sign = sign};
	CHECK(neo_client_new(NULL, 0, NULL) == NEO_EINVAL);
	const uint8_t garbage[] = {0xff, 0xff, 0xff};
	CHECK(neo_client_new(garbage, sizeof garbage, &cb) == NEO_EINVAL);

	neo_handle h = neo_client_new(NULL, 0, &cb);
	CHECK(h > 0);
	CHECK(neo_debug_echo(h, "from C") == NEO_OK);

	struct timespec deadline;
	clock_gettime(CLOCK_REALTIME, &deadline);
	deadline.tv_sec += 5;
	pthread_mutex_lock(&mu);
	while (!(status_events && echo_seen))
		if (pthread_cond_timedwait(&cv, &mu, &deadline) != 0) break;
	int ok = status_events == 1 && echo_seen;
	pthread_mutex_unlock(&mu);
	CHECK(ok);

	/* The rest of the ABI links and answers as a disconnected client does. */
	uint8_t hash[32] = {0};
	CHECK(neo_connect(h, NULL, 0) == NEO_EINVAL);
	CHECK(neo_disconnect(h) == NEO_OK);
	CHECK(neo_retry_now(h) == NEO_ESTATE);
	CHECK(neo_send(h, NULL, 0) == NEO_EINVAL);
	CHECK(neo_send_voice(h, NEO_TARGET_LOOPBACK, 0, 0, NULL, NULL, 0) == NEO_ENOTSYNCED);
	CHECK(neo_blob_get(h, hash) == NEO_ESTATE);
	CHECK(neo_blob_put(h, NULL, 0, NULL, 0) == NEO_EINVAL);
	CHECK(neo_blob_cancel(h, 1) == NEO_EINVAL);
	CHECK(neo_set_log_level(h, NEO_LOG_DEBUG) == NEO_OK);
	CHECK(neo_set_log_level(h, 0) == NEO_EINVAL);

	/* Camera video, disconnected. CameraStartOptions{capture_width: 640,
	 * capture_height: 360} by hand. */
	const uint8_t cam_opts[] = {0x08, 0x80, 0x05, 0x10, 0xe8, 0x02};
	neo_camera_callbacks ccb = {.size = sizeof ccb, .ctx = NULL, .on_camera_frame = on_camera_frame};
	neo_camera_callbacks small = {.size = 1};
	neo_camera_order order;
	CHECK(neo_camera_set_callbacks(h, &small) == NEO_EINVAL);
	CHECK(neo_camera_set_callbacks(h, &ccb) == NEO_OK);
	CHECK(neo_camera_set_callbacks(h, NULL) == NEO_OK);
	CHECK(neo_camera_set_callbacks(h, &ccb) == NEO_OK);
	CHECK(neo_camera_start(h, NULL, 0) == NEO_EINVAL);
	CHECK(neo_camera_start(h, cam_opts, sizeof cam_opts) == NEO_ESTATE);
	CHECK(neo_camera_replace(h, cam_opts, sizeof cam_opts) == NEO_ESTATE);
	CHECK(neo_camera_set_quality(h, NEO_CAMERA_QUALITY_HIGH) == NEO_ESTATE);
	CHECK(neo_camera_set_quality(h, 9) == NEO_EINVAL);
	CHECK(neo_camera_stop(h) == NEO_OK);
	CHECK(neo_camera_frame(h, 0, NULL) == NEO_EINVAL);
	CHECK(neo_camera_frame(h, 0, &order) == NEO_ESTATE);
	CHECK(order.token == 0 && order.n_layers == 0);
	CHECK(neo_camera_submit(h, 1, 0, NEO_CAMERA_KEYFRAME, 0, NULL, 0) == NEO_ESTATE);
	CHECK(neo_camera_submit(h, 1, 0, 0x80, 0, NULL, 0) == NEO_EINVAL);
	CHECK(neo_camera_watch(h, NULL, 0) == NEO_ESTATE);
	CHECK(neo_camera_decoder_reset(h, 1) == NEO_ESTATE);

	CHECK(neo_client_free(h) == NEO_OK);
	CHECK(neo_client_free(h) == NEO_EBADHANDLE);
	CHECK(neo_debug_echo(h, "late") == NEO_EBADHANDLE);
	CHECK(neo_camera_stop(h) == NEO_EBADHANDLE);
	printf("abi_check: ok (%s)\n", v);
	return 0;
}
