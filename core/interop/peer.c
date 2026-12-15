/* Exercise two real C clients against one server. */
#define _POSIX_C_SOURCE 200809L

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "libneo.h"

#if defined(__APPLE__)
#include <CommonCrypto/CommonDigest.h>
#include <Security/Security.h>
#else
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/param_build.h>
#include <openssl/params.h>
#include <openssl/sha.h>
#endif

#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "peer: FAILED: %s (line %d)\n", #cond, __LINE__); exit(1); } } while (0)

enum { PHASE_CONNECTED = 4, PHASE_RECONNECTING = 5, PHASE_FAILED = 6, SHA256_BYTES = 32, X963_KEY_BYTES = 97 };

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static int connected, failed, server_messages;

static int wait_for(const int *flag, int seconds) {
	struct timespec deadline;
	clock_gettime(CLOCK_REALTIME, &deadline);
	deadline.tv_sec += seconds;
	pthread_mutex_lock(&mu);
	while (!*flag && !failed)
		if (pthread_cond_timedwait(&cv, &mu, &deadline) != 0) break;
	int ok = *flag;
	pthread_mutex_unlock(&mu);
	return ok;
}

static uint8_t *unhex(const char *text, size_t *len) {
	size_t n = strlen(text);
	CHECK(n % 2 == 0);
	uint8_t *out = malloc(n / 2 + 1);
	CHECK(out != NULL);
	for (size_t i = 0; i < n / 2; i++) {
		unsigned byte;
		CHECK(sscanf(text + 2 * i, "%2x", &byte) == 1);
		out[i] = (uint8_t)byte;
	}
	*len = n / 2;
	return out;
}

typedef struct {
	const uint8_t *data;
	size_t len;
} bytes;

static int read_varint(const uint8_t **p, const uint8_t *end, uint64_t *value) {
	*value = 0;
	for (unsigned shift = 0; *p < end && shift <= 63; shift += 7) {
		uint8_t byte = *(*p)++;
		*value |= (uint64_t)(byte & 127) << shift;
		if (!(byte & 128)) return 1;
	}
	return 0;
}

static uint64_t varint_field(const uint8_t *data, size_t len, uint32_t field) {
	const uint8_t *p = data, *end = data + len;
	while (p < end) {
		uint64_t key, n;
		if (!read_varint(&p, end, &key)) break;
		switch (key & 7) {
		case 0:
			if (!read_varint(&p, end, &n)) return 0;
			if (key >> 3 == field) return n;
			continue;
		case 1: n = 8; break;
		case 2:
			if (!read_varint(&p, end, &n)) return 0;
			break;
		case 5: n = 4; break;
		default: return 0;
		}
		if (n > (uint64_t)(end - p)) break;
		p += n;
	}
	return 0;
}

static bytes bytes_field(bytes message, uint32_t field) {
	if (!message.data) return (bytes){0};
	const uint8_t *p = message.data, *end = p + message.len;
	while (p < end) {
		uint64_t key, n = 0;
		if (!read_varint(&p, end, &key)) break;
		switch (key & 7) {
		case 0:
			if (!read_varint(&p, end, &n)) return (bytes){0};
			continue;
		case 1: n = 8; break;
		case 2:
			if (!read_varint(&p, end, &n)) return (bytes){0};
			if (n > (uint64_t)(end - p)) return (bytes){0};
			if (key >> 3 == field) return (bytes){p, (size_t)n};
			break;
		case 5: n = 4; break;
		default: return (bytes){0};
		}
		if (n > (uint64_t)(end - p)) break;
		p += n;
	}
	return (bytes){0};
}

static int same_bytes(bytes a, const uint8_t *b, size_t len) {
	return a.data && a.len == len && memcmp(a.data, b, len) == 0;
}

static uint8_t self_marker, peer_marker;
static uint64_t session, transport;
static int peer_voice, loopback, sign_count, reconnecting;
static uint32_t peer_session, viewed_share;
static int started, ended, stopped;
static uint32_t local_share, received, last_received;
static int64_t key_time;
static int have_key;
static bytes video[2];
static uint8_t blob[280000], hash[SHA256_BYTES];
static uint64_t blob_id, header_id;
static int blob_terminal, blob_put, blob_ok;

static int der_int(const uint8_t **p, const uint8_t *end, uint8_t out[32]) {
	if (end - *p < 2 || (*p)[0] != 0x02) return 0;
	size_t len = (*p)[1];
	const uint8_t *value = *p + 2;
	if (len == 0 || len > (size_t)(end - value)) return 0;
	*p = value + len;
	while (len > 32 && *value == 0) {
		value++;
		len--;
	}
	if (len > 32) return 0;
	memset(out, 0, 32);
	memcpy(out + 32 - len, value, len);
	return 1;
}

static int signature_bytes(const uint8_t *der, size_t len, uint8_t out[64]) {
	if (len < 2 || der[0] != 0x30 || der[1] != len - 2) return 0;
	const uint8_t *p = der + 2, *end = der + len;
	return der_int(&p, end, out) && der_int(&p, end, out + 32) && p == end;
}

#if defined(__APPLE__)
static SecKeyRef key;

static void load_key(const uint8_t *x963) {
	CFDataRef data = CFDataCreate(NULL, x963, X963_KEY_BYTES);
	const void *names[] = {kSecAttrKeyType, kSecAttrKeyClass};
	const void *values[] = {kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClassPrivate};
	CFDictionaryRef attrs = CFDictionaryCreate(NULL, names, values, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	key = SecKeyCreateWithData(data, attrs, NULL);
	CFRelease(attrs);
	CFRelease(data);
	CHECK(key != NULL);
}

static int sign_message(const uint8_t *message, size_t len, uint8_t out[64]) {
	CFDataRef data = CFDataCreate(NULL, message, (CFIndex)len);
	CFDataRef der = SecKeyCreateSignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256, data, NULL);
	CFRelease(data);
	if (!der) return 0;
	int ok = signature_bytes(CFDataGetBytePtr(der), (size_t)CFDataGetLength(der), out);
	CFRelease(der);
	return ok;
}

static void free_key(void) { CFRelease(key); }

static void hash_blob(void) { CC_SHA256(blob, sizeof blob, hash); }
#else
static EVP_PKEY *key;

static void load_key(const uint8_t *x963) {
	/* Go supplies 04 || X || Y || D. OpenSSL takes the encoded public point
	 * and the private scalar as separate provider parameters. */
	BIGNUM *private = BN_bin2bn(x963 + 65, X963_KEY_BYTES - 65, NULL);
	OSSL_PARAM_BLD *builder = OSSL_PARAM_BLD_new();
	EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
	CHECK(private && builder && ctx);
	CHECK(OSSL_PARAM_BLD_push_utf8_string(builder, OSSL_PKEY_PARAM_GROUP_NAME, "prime256v1", 0));
	CHECK(OSSL_PARAM_BLD_push_octet_string(builder, OSSL_PKEY_PARAM_PUB_KEY, x963, 65));
	CHECK(OSSL_PARAM_BLD_push_BN(builder, OSSL_PKEY_PARAM_PRIV_KEY, private));
	OSSL_PARAM *params = OSSL_PARAM_BLD_to_param(builder);
	CHECK(params && EVP_PKEY_fromdata_init(ctx) > 0);
	CHECK(EVP_PKEY_fromdata(ctx, &key, EVP_PKEY_KEYPAIR, params) > 0);
	OSSL_PARAM_free(params);
	EVP_PKEY_CTX_free(ctx);
	OSSL_PARAM_BLD_free(builder);
	BN_clear_free(private);
}

static int sign_message(const uint8_t *message, size_t len, uint8_t out[64]) {
	EVP_MD_CTX *ctx = EVP_MD_CTX_new();
	if (!ctx) return 0;
	uint8_t der[72];
	size_t der_len = sizeof der;
	int ok = EVP_DigestSignInit(ctx, NULL, EVP_sha256(), NULL, key) == 1 &&
	         EVP_DigestSign(ctx, der, &der_len, message, len) == 1 &&
	         signature_bytes(der, der_len, out);
	EVP_MD_CTX_free(ctx);
	return ok;
}

static void free_key(void) { EVP_PKEY_free(key); }

static void hash_blob(void) { CHECK(SHA256(blob, sizeof blob, hash) != NULL); }
#endif

static int32_t count_sign(void *ctx, const uint8_t *msg, size_t len, uint8_t out_sig[64]) {
	(void)ctx;
	pthread_mutex_lock(&mu);
	sign_count++;
	pthread_mutex_unlock(&mu);
	return sign_message(msg, len, out_sig) ? 0 : 1;
}

static void peer_event(void *ctx, int32_t kind, const uint8_t *pb, size_t len) {
	(void)ctx;
	pthread_mutex_lock(&mu);
	if (kind == NEO_EVENT_STATUS && len != 0) {
		uint64_t phase = varint_field(pb, len, 1);
		if (phase == PHASE_CONNECTED) {
			transport = varint_field(pb, len, 6);
			session = varint_field(pb, len, 9);
			connected = 1;
		}
		if (phase == PHASE_RECONNECTING) {
			reconnecting = 1;
			connected = started = peer_voice = loopback = received = have_key = ended = 0;
			viewed_share = local_share = last_received = 0;
		}
		if (phase == PHASE_FAILED) {
			failed = 1;
			bytes code = bytes_field((bytes){pb, len}, 12);
			bytes message = bytes_field((bytes){pb, len}, 3);
			fprintf(stderr, "peer failed: %.*s %.*s\n", (int)code.len, code.data ? (const char *)code.data : "",
			        (int)message.len, message.data ? (const char *)message.data : "");
		}
	}
	if (kind == NEO_EVENT_SERVER_MESSAGE) server_messages++;
	if (kind == NEO_EVENT_CAMERA) {
		bytes event = {pb, len}, viewer = bytes_field(event, 4);
		bytes start = bytes_field(event, 1);
		if (start.data) {
			uint32_t share = varint_field(start.data, start.len, 1);
			CHECK(share && share != local_share);
			if (local_share) CHECK(varint_field(start.data, start.len, 8));
			local_share = share;
			started = 1;
		}
		bytes stop = bytes_field(event, 2);
		if (stop.data && varint_field(stop.data, stop.len, 1) == 1) stopped = 1;
		if (viewer.data && varint_field(viewer.data, viewer.len, 1) == peer_session) {
			ended = varint_field(viewer.data, viewer.len, 6);
			viewed_share = varint_field(viewer.data, viewer.len, 2);
		}
	}
	if (kind == NEO_EVENT_BLOB && len != 0) {
		bytes message = {pb, len};
		bytes header = bytes_field(message, 10), done = bytes_field(message, 12);
		bytes error = bytes_field(message, 13);
		if (header.data && varint_field(pb, len, 4) == sizeof blob &&
		    same_bytes(bytes_field(message, 3), (const uint8_t *)"image/png", 9))
			header_id = varint_field(pb, len, 1);
		if (done.data || error.data) {
			blob_id = varint_field(pb, len, 1);
			blob_terminal = 1;
			blob_ok = done.data && !error.data && same_bytes(bytes_field(message, 2), hash, sizeof hash) &&
			          (blob_put || same_bytes(bytes_field(done, 1), blob, sizeof blob));
			if (error.data) {
				bytes text = bytes_field(error, 2);
				fprintf(stderr, "blob failed: %.*s\n", (int)text.len, text.data ? (const char *)text.data : "");
			}
		}
	}
	pthread_cond_broadcast(&cv);
	pthread_mutex_unlock(&mu);
}

static void peer_frame(void *ctx, const neo_voice_frame *frame) {
	(void)ctx;
	if (frame->opus_len != 4 || frame->opus[0] != 0x78 || frame->opus[2] != 0x42 ||
	    frame->opus[3] != 0x63 || frame->flags != 0 || frame->pos || frame->recv_mono_ns == 0 || frame->seq % 2)
		return;
	pthread_mutex_lock(&mu);
	if (frame->context == NEO_CONTEXT_NORMAL && frame->sender != session && frame->opus[1] == peer_marker) {
		peer_session = frame->sender;
		peer_voice = 1;
	}
	if (frame->context == NEO_CONTEXT_LOOPBACK && frame->sender == session && frame->opus[1] == self_marker)
		loopback = 1;
	pthread_mutex_unlock(&mu);
}

static void transfer_blob(neo_handle client, const uint8_t *metadata, size_t len) {
	memcpy(blob, "\x89PNG\r\n\x1a\n", 8);
	memset(blob + 8, self_marker, sizeof blob - 8);
	hash_blob();

	pthread_mutex_lock(&mu);
	blob_put = 1;
	pthread_mutex_unlock(&mu);
	int64_t put = neo_blob_put(client, metadata, len, blob, sizeof blob);
	CHECK(put > 0);
	CHECK(wait_for(&blob_terminal, 15));
	pthread_mutex_lock(&mu);
	CHECK(blob_ok && blob_id == (uint64_t)put);
	blob_put = blob_terminal = blob_ok = 0;
	pthread_mutex_unlock(&mu);

	int64_t get = neo_blob_get(client, hash);
	CHECK(get > 0);
	CHECK(wait_for(&blob_terminal, 15));
	pthread_mutex_lock(&mu);
	CHECK(blob_ok && blob_id == (uint64_t)get && header_id == (uint64_t)get);
	pthread_mutex_unlock(&mu);
	CHECK(neo_blob_cancel(client, get) == NEO_EINVAL);
}

static void send_voice(neo_handle client, uint8_t target, uint16_t seq, const uint8_t *opus, size_t len) {
	int32_t rc = neo_send_voice(client, target, seq, 0, NULL, opus, len);
	CHECK(rc == NEO_OK || rc == NEO_EWAIT || rc == NEO_ENOTSYNCED);
}

static void exchange_voice(neo_handle client, const char *self_done, const char *peer_done) {
	int ready = 0;
	const uint8_t opus[] = {0x78, self_marker, 0x42, 0x63};
	for (uint16_t seq = 0; seq < 4000; seq += 4) {
		send_voice(client, NEO_TARGET_CHANNEL, seq, opus, sizeof opus);
		send_voice(client, NEO_TARGET_LOOPBACK, seq + 2, opus, sizeof opus);
		pthread_mutex_lock(&mu);
		int heard = peer_voice && loopback;
		pthread_mutex_unlock(&mu);
		if (heard && !ready) {
			FILE *done = fopen(self_done, "w");
			CHECK(done && fclose(done) == 0);
			ready = 1;
		}
		if (ready && access(peer_done, F_OK) == 0) return;
		const struct timespec delay = {.tv_nsec = 20 * 1000 * 1000};
		nanosleep(&delay, NULL);
	}
	pthread_mutex_lock(&mu);
	fprintf(stderr, "voice timed out: peer=%d loopback=%d\n", peer_voice, loopback);
	pthread_mutex_unlock(&mu);
	CHECK(0);
}

static void on_video(void *ctx, const neo_video_frame *f) {
	(void)ctx;
	pthread_mutex_lock(&mu);
	if (f->reset) {
		have_key = 0;
	} else {
		CHECK(f->sender == peer_session && f->share_id && f->share_id == viewed_share);
		CHECK(f->layer == 0 && f->width == 320 && f->height == 180 && f->present_mono_ns);
		CHECK(same_bytes(video[!f->keyframe], f->data, f->len));
		if (f->keyframe) {
			have_key = 1;
			key_time = f->timestamp_us;
		} else {
			CHECK(have_key && f->timestamp_us > key_time);
			received = f->share_id;
		}
	}
	pthread_mutex_unlock(&mu);
}

// CameraWatchSet { wants: [{ session: id }] }. The peer's session is
// learned at runtime from authenticated voice and may change on reconnect.
static void watch_peer(neo_handle h) {
	pthread_mutex_lock(&mu);
	uint32_t id = peer_session;
	pthread_mutex_unlock(&mu);
	CHECK(id);
	uint8_t set[8] = {0x0a, 0, 0x08};
	size_t n = 3;
	do {
		set[n++] = (id & 127) | (id > 127 ? 128 : 0);
		id >>= 7;
	} while (id);
	set[1] = (uint8_t)(n - 2);
	CHECK(neo_camera_watch(h, set, n) == NEO_OK);
}

static void exchange_video(neo_handle h, const char *self, const char *peer, const char *phase, int renew_watch, uint16_t fps) {
	char mine[1024], theirs[1024];
	CHECK(snprintf(mine, sizeof mine, "%s.%s", self, phase) < (int)sizeof mine);
	CHECK(snprintf(theirs, sizeof theirs, "%s.%s", peer, phase) < (int)sizeof theirs);
	CHECK(wait_for(&started, 15));
	if (renew_watch) watch_peer(h);
	int ready = 0;
	for (int i = 0; i < 375; i++) {
		if (ready && access(theirs, F_OK) == 0) {
			pthread_mutex_lock(&mu);
			started = 0;
			pthread_mutex_unlock(&mu);
			return;
		}
		neo_camera_order order = {0};
		int64_t token = neo_camera_frame(h, 0, &order);
		CHECK(token >= 0);
		if (token) {
			CHECK(order.fps == fps);
			CHECK(order.encode == 1 && order.layers[0].encode && order.token == token);
			int key = order.layers[0].keyframe;
			bytes data = video[!key];
			int rc = neo_camera_submit(h, order.token, 0, key ? NEO_CAMERA_KEYFRAME : 0, 0, data.data, data.len);
			CHECK(rc == NEO_OK || rc == NEO_EWAIT);
		}
		pthread_mutex_lock(&mu);
		int seen = received && received != last_received;
		if (seen && !ready) last_received = received;
		pthread_mutex_unlock(&mu);
		if (seen && !ready) {
			FILE *file = fopen(mine, "w");
			CHECK(file && fclose(file) == 0);
			ready = 1;
		}
		nanosleep(&(struct timespec){.tv_nsec = 40000000}, NULL);
	}
	CHECK(0);
}

int main(int argc, char **argv) {
	CHECK(argc == 11);
	for (int i = 0; i < 2; ++i) {
		char path[128];
		snprintf(path, sizeof path, "../../internal/vp9/testdata/real/s320-%02d.bin", i);
		FILE *file = fopen(path, "rb");
		CHECK(file && fseek(file, 0, SEEK_END) == 0);
		long len = ftell(file);
		CHECK(len > 0);
		rewind(file);
		uint8_t *data = malloc(len);
		CHECK(data && fread(data, 1, len, file) == (size_t)len);
		fclose(file);
		video[i] = (bytes){data, (size_t)len};
	}
	size_t cfg_len, opts_len, key_len, blob_len;
	uint8_t *cfg = unhex(argv[1], &cfg_len), *opts = unhex(argv[2], &opts_len), *x963 = unhex(argv[3], &key_len),
	        *metadata = unhex(argv[4], &blob_len);
	self_marker = (uint8_t)argv[5][0];
	peer_marker = (uint8_t)argv[6][0];
	uint64_t expected_transport = (uint64_t)strtoul(argv[7], NULL, 10);
	CHECK(key_len == X963_KEY_BYTES);
	load_key(x963);
	free(x963);

	neo_callbacks cb = {.on_event = peer_event, .on_voice = peer_frame, .sign = count_sign};
	neo_handle h = neo_client_new(cfg, cfg_len, &cb);
	CHECK(h > 0);
	free(cfg);
	neo_camera_callbacks camera = {.size = sizeof camera, .on_camera_frame = on_video};
	CHECK(neo_camera_set_callbacks(h, &camera) == NEO_OK);
	CHECK(neo_connect(h, opts, opts_len) == NEO_OK);
	free(opts);
	CHECK(wait_for(&connected, 30));
	pthread_mutex_lock(&mu);
	CHECK(session != 0 && transport == expected_transport && sign_count == 2 && server_messages >= 3);
	pthread_mutex_unlock(&mu);

	exchange_voice(h, argv[8], argv[9]);
	transfer_blob(h, metadata, blob_len);
	free(metadata);
	size_t len;
	uint8_t *opts_camera = unhex(argv[10], &len);
	CHECK(neo_camera_start(h, opts_camera, len) == NEO_OK);
	exchange_video(h, argv[8], argv[9], "camera", 1, 30);
	CHECK(wait_for(&reconnecting, 15));
	CHECK(wait_for(&connected, 30));
	pthread_mutex_lock(&mu);
	CHECK(session && transport == expected_transport && sign_count >= 4);
	pthread_mutex_unlock(&mu);
	char mine[1024], theirs[1024];
	snprintf(mine, sizeof mine, "%s.voice2", argv[8]);
	snprintf(theirs, sizeof theirs, "%s.voice2", argv[9]);
	exchange_voice(h, mine, theirs);
	exchange_video(h, argv[8], argv[9], "restored", 1, 30);
	CHECK(neo_camera_replace(h, opts_camera, len) == NEO_OK);
	free(opts_camera);
	exchange_video(h, argv[8], argv[9], "replaced", 0, 30);
	CHECK(neo_camera_set_quality(h, NEO_CAMERA_QUALITY_VERY_LOW) == NEO_OK);
	exchange_video(h, argv[8], argv[9], "preset", 0, 15);
	CHECK(neo_camera_stop(h) == NEO_OK);
	CHECK(wait_for(&stopped, 5) && wait_for(&ended, 5));
	CHECK(neo_client_free(h) == NEO_OK);
	free((void *)video[0].data);
	free((void *)video[1].data);
	free_key();
	printf("peer: ok (%s, path %llu)\n", neo_version(), (unsigned long long)expected_transport);
	return 0;
}
