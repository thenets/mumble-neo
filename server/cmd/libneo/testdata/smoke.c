/*
 * The libneo smoke test: a C program linked with the c-archive that drives
 * the ABI against a real server, the way the Swift app will. smoke_test.go
 * (next directory up) builds the archive, compiles this file, starts an
 * in-process test server and runs it:
 *
 *   smoke <ClientConfig hex> <ConnectOptions hex> <ClientMessage(Ping) hex> <key hex>
 *
 * key is the identity's private key as 04||X||Y||D (97 bytes, the X9.63
 * form Security.framework imports); sign() signs with Security.framework
 * and converts its DER signature to the 64-byte r||s libneo wants, as
 * CryptoKit's rawRepresentation gives it. It checks: neo_version, new,
 * connect, STATUS events up to CONNECTED, SERVER_MESSAGE events (the
 * snapshot), neo_send and its reply by req, a STATS event, and that
 * neo_client_free waits for a callback in flight and that nothing is
 * delivered after it returns.
 *
 * macOS only (Security.framework). In testdata/ so the go tool never
 * compiles it into the package.
 */
#include <Security/Security.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "libneo.h"

#define CHECK(cond)                                                                       \
	do {                                                                              \
		if (!(cond)) {                                                            \
			fprintf(stderr, "smoke: FAILED: %s (line %d)\n", #cond, __LINE__); \
			exit(1);                                                          \
		}                                                                         \
	} while (0)

/* ---- a minimal protobuf reader: the varint value of one field ------------ */

static int read_varint(const uint8_t **p, const uint8_t *end, uint64_t *v) {
	*v = 0;
	for (int shift = 0; *p < end && shift < 64; shift += 7) {
		uint8_t b = *(*p)++;
		*v |= (uint64_t)(b & 0x7f) << shift;
		if (!(b & 0x80)) return 1;
	}
	return 0;
}

/* The value of varint field `field` in a message (0 when absent). */
static uint64_t varint_field(const uint8_t *pb, size_t len, uint32_t field) {
	const uint8_t *p = pb, *end = pb + len;
	while (p < end) {
		uint64_t key, v;
		if (!read_varint(&p, end, &key)) return 0;
		switch (key & 7) {
		case 0:
			if (!read_varint(&p, end, &v)) return 0;
			if ((key >> 3) == field) return v;
			break;
		case 1: p += 8; break;
		case 2:
			if (!read_varint(&p, end, &v)) return 0;
			p += v;
			break;
		case 5: p += 4; break;
		default: return 0;
		}
	}
	return 0;
}

/* ---- events --------------------------------------------------------------- */

enum { PHASE_IDLE = 0, PHASE_CONNECTED = 4, PHASE_FAILED = 6 };

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static int connected, failed, server_messages, stats, events;
static uint64_t want_req;
static int got_reply;
/* The free test: the next STATS callback sleeps while in_cb is set. */
static int hold_stats, in_cb, cb_done;

static void on_event(void *ctx, int32_t kind, const uint8_t *pb, size_t len) {
	(void)ctx;
	int sleep_here = 0;
	pthread_mutex_lock(&mu);
	events++;
	switch (kind) {
	case NEO_EVENT_STATUS: {
		uint64_t phase = varint_field(pb, len, 1);
		if (phase == PHASE_CONNECTED) connected = 1;
		if (phase == PHASE_FAILED) failed = 1;
		break;
	}
	case NEO_EVENT_SERVER_MESSAGE:
		server_messages++;
		if (want_req && varint_field(pb, len, 1) == want_req) got_reply = 1;
		break;
	case NEO_EVENT_STATS:
		stats++;
		if (hold_stats && !cb_done) {
			hold_stats = 0;
			in_cb = 1;
			sleep_here = 1;
		}
		break;
	}
	pthread_cond_broadcast(&cv);
	pthread_mutex_unlock(&mu);
	if (sleep_here) {
		usleep(300 * 1000);
		pthread_mutex_lock(&mu);
		in_cb = 0;
		cb_done = 1;
		pthread_cond_broadcast(&cv);
		pthread_mutex_unlock(&mu);
	}
}

static void on_voice(void *ctx, const neo_voice_frame *f) { (void)ctx; (void)f; }

/* Wait (up to secs) until *flag is non-zero. */
static int wait_for(int *flag, int secs) {
	struct timespec deadline;
	clock_gettime(CLOCK_REALTIME, &deadline);
	deadline.tv_sec += secs;
	pthread_mutex_lock(&mu);
	while (!*flag && !failed)
		if (pthread_cond_timedwait(&cv, &mu, &deadline) != 0) break;
	int ok = *flag != 0;
	pthread_mutex_unlock(&mu);
	return ok;
}

/* ---- signing with Security.framework ------------------------------------ */

static SecKeyRef key;

/* DER INTEGER at *p → 32 big-endian bytes. */
static int der_int(const uint8_t **p, const uint8_t *end, uint8_t out[32]) {
	if (*p + 2 > end || (*p)[0] != 0x02) return 0;
	size_t n = (*p)[1];
	const uint8_t *v = *p + 2;
	if (v + n > end) return 0;
	*p = v + n;
	while (n > 32 && *v == 0) v++, n--;
	if (n > 32) return 0;
	memset(out, 0, 32);
	memcpy(out + 32 - n, v, n);
	return 1;
}

static int32_t sign(void *ctx, const uint8_t *msg, size_t len, uint8_t out_sig[64]) {
	(void)ctx;
	CFDataRef data = CFDataCreate(NULL, msg, (CFIndex)len);
	CFErrorRef err = NULL;
	CFDataRef der = SecKeyCreateSignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256, data, &err);
	CFRelease(data);
	if (!der) return 1;
	const uint8_t *p = CFDataGetBytePtr(der), *end = p + CFDataGetLength(der);
	int ok = p + 2 <= end && p[0] == 0x30 && (p += 2, der_int(&p, end, out_sig) && der_int(&p, end, out_sig + 32));
	CFRelease(der);
	return ok ? 0 : 1;
}

static void load_key(const uint8_t *x963, size_t len) {
	CFDataRef data = CFDataCreate(NULL, x963, (CFIndex)len);
	const void *keys[] = {kSecAttrKeyType, kSecAttrKeyClass};
	const void *vals[] = {kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClassPrivate};
	CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, vals, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFErrorRef err = NULL;
	key = SecKeyCreateWithData(data, attrs, &err);
	CFRelease(attrs);
	CFRelease(data);
	CHECK(key != NULL);
}

/* ---- main ----------------------------------------------------------------- */

static uint8_t *unhex(const char *s, size_t *n) {
	size_t l = strlen(s);
	CHECK(l % 2 == 0);
	uint8_t *b = malloc(l / 2 + 1);
	for (size_t i = 0; i < l / 2; i++) {
		unsigned v;
		CHECK(sscanf(s + 2 * i, "%2x", &v) == 1);
		b[i] = (uint8_t)v;
	}
	*n = l / 2;
	return b;
}

int main(int argc, char **argv) {
	CHECK(argc == 5);
	size_t cfg_len, opts_len, ping_len, key_len;
	uint8_t *cfg = unhex(argv[1], &cfg_len), *opts = unhex(argv[2], &opts_len), *ping = unhex(argv[3], &ping_len),
		*x963 = unhex(argv[4], &key_len);
	load_key(x963, key_len);

	const char *v = neo_version();
	CHECK(v != NULL && strncmp(v, "libneo ", 7) == 0);

	neo_callbacks cb = {.ctx = NULL, .on_event = on_event, .on_voice = on_voice, .sign = sign};
	neo_handle h = neo_client_new(cfg, cfg_len, &cb);
	CHECK(h > 0);
	/* Go copied every input: these buffers may go now. */
	memset(cfg, 0, cfg_len);
	CHECK(neo_connect(h, opts, opts_len) == NEO_OK);
	memset(opts, 0, opts_len);

	CHECK(wait_for(&connected, 30));
	pthread_mutex_lock(&mu);
	int snapshot = server_messages;
	pthread_mutex_unlock(&mu);
	CHECK(snapshot >= 3); /* ServerHello, ServerConfig, ..., ServerSync */

	int64_t req = neo_send(h, ping, ping_len);
	CHECK(req > 0);
	pthread_mutex_lock(&mu);
	want_req = (uint64_t)req;
	pthread_mutex_unlock(&mu);
	CHECK(wait_for(&got_reply, 10));
	CHECK(wait_for(&stats, 10));

	/* Voice before E2EE has a key for an empty channel still answers. */
	const uint8_t opus[] = {0x78, 1, 2, 3};
	int32_t rc = neo_send_voice(h, NEO_TARGET_CHANNEL, 0, 0, NULL, opus, sizeof opus);
	CHECK(rc == NEO_OK || rc == NEO_EWAIT || rc == NEO_ENOTSYNCED);

	/* neo_client_free waits for the callback in flight. */
	pthread_mutex_lock(&mu);
	hold_stats = 1;
	pthread_mutex_unlock(&mu);
	CHECK(wait_for(&in_cb, 10));
	CHECK(neo_client_free(h) == NEO_OK);
	pthread_mutex_lock(&mu);
	int done = cb_done, inside = in_cb, n = events;
	pthread_mutex_unlock(&mu);
	CHECK(done == 1 && inside == 0);
	usleep(300 * 1000);
	pthread_mutex_lock(&mu);
	CHECK(events == n); /* nothing after free */
	pthread_mutex_unlock(&mu);
	CHECK(neo_client_free(h) == NEO_EBADHANDLE);

	printf("smoke: ok (%s; %d server messages, %d stats)\n", v, server_messages, stats);
	return 0;
}
