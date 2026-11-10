/*
 * A C smoke test of the libneo archive (macos/scripts/libneo.sh builds and
 * runs it after every build): it compiles against the hand-written
 * libneo.h, so every prototype there must resolve to a Go export of the
 * archive when linked, and it drives the implemented part of the ABI:
 * version, new, the echo through the dispatcher, the disconnected answers
 * of the rest, and free. (smoke.c, run by smoke_test.go, connects for real.)
 *
 * In testdata/ so the go tool never compiles it into the package.
 */
#include <pthread.h>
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

	CHECK(neo_client_free(h) == NEO_OK);
	CHECK(neo_client_free(h) == NEO_EBADHANDLE);
	CHECK(neo_debug_echo(h, "late") == NEO_EBADHANDLE);
	printf("abi_check: ok (%s)\n", v);
	return 0;
}
