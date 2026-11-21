/* A smoke test of neovpx (neo_vpx.h) on the host, run by dotnet/scripts/native.sh:
 * keyframes, the temporal layer pattern, rate control, decoding every frame,
 * decoding only temporal layer 0, a reset to another size, and the encode time
 * per frame. Exits non-zero on any failure. NEO_VPX_BENCH=1 also times speeds 5..9. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "neo_vpx.h"

static int failures;
#define CHECK(cond, ...)                                     \
	do {                                                     \
		if (!(cond)) {                                       \
			failures++;                                      \
			fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
			fprintf(stderr, __VA_ARGS__);                    \
			fputc('\n', stderr);                             \
		}                                                    \
	} while (0)

static double now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

typedef struct {
	int w, h, cw, ch;
	uint8_t *y, *u, *v;
} picture;

static picture pic_new(int w, int h) {
	picture p = { w, h, (w + 1) / 2, (h + 1) / 2, NULL, NULL, NULL };
	p.y = malloc((size_t)w * h);
	p.u = malloc((size_t)p.cw * p.ch);
	p.v = malloc((size_t)p.cw * p.ch);
	return p;
}

static void pic_free(picture *p) {
	free(p->y);
	free(p->u);
	free(p->v);
}

/* Frame i of a moving pattern: a gradient and a texture drifting at different
 * speeds, with a little noise, so the encoder has real work. */
static void pic_fill(picture *p, int i) {
	uint32_t seed = 0x9e3779b9u * (uint32_t)(i + 1);
	for (int r = 0; r < p->h; r++)
		for (int c = 0; c < p->w; c++) {
			seed = seed * 1664525u + 1013904223u;
			double t = 50 * sin((c + 3.0 * i) / 19.0) * cos((r - 2.0 * i) / 13.0);
			int g = ((c + r + 4 * i) * 255 / (p->w + p->h)) & 255;
			int val = g / 2 + 64 + (int)t + (int)((seed >> 28) & 7) - 4;
			p->y[(size_t)r * p->w + c] = (uint8_t)(val < 0 ? 0 : val > 255 ? 255 : val);
		}
	for (int r = 0; r < p->ch; r++)
		for (int c = 0; c < p->cw; c++) {
			p->u[(size_t)r * p->cw + c] = (uint8_t)(96 + ((c + i) * 64 / p->cw));
			p->v[(size_t)r * p->cw + c] = (uint8_t)(160 - ((r + i) * 64 / p->ch));
		}
}

static double psnr_y(const picture *p, const neo_vpx_image *img) {
	double se = 0;
	for (int r = 0; r < p->h; r++)
		for (int c = 0; c < p->w; c++) {
			int d = p->y[(size_t)r * p->w + c] - img->planes[0][(size_t)r * img->strides[0] + c];
			se += d * d;
		}
	double mse = se / ((double)p->w * p->h);
	return mse == 0 ? 99 : 10 * log10(255.0 * 255.0 / mse);
}

typedef struct {
	uint8_t *data;
	int len;
	uint32_t flags, tid;
} frame;

typedef struct {
	int n, dropped;
	frame *f; /* n entries; len 0 = dropped */
	double bytes, encode_ms;
} stream;

static void stream_free(stream *s) {
	for (int i = 0; i < s->n; i++) free(s->f[i].data);
	free(s->f);
}

/* Encode n frames; a forced keyframe at force_at (-1: none); reconfigure to
 * half the bitrate at reconf_at (-1: never). */
static stream encode(int w, int h, uint32_t layers, uint32_t fps, uint32_t bps, int32_t speed, int n, int force_at, int reconf_at) {
	stream s = { n, 0, calloc((size_t)n, sizeof(frame)), 0, 0 };
	neo_vpx_enc_config cfg = { sizeof cfg, (uint32_t)w, (uint32_t)h, fps, bps, layers, speed, 0 };
	int32_t err = 1;
	neo_vpx_enc *e = neo_vpx_enc_new(&cfg, &err);
	CHECK(e && err == 0, "enc_new %dx%d L1T%u: %d %s", w, h, layers, err, neo_vpx_strerror(err));
	if (!e) return s;
	picture p = pic_new(w, h);
	for (int i = 0; i < n; i++) {
		if (i == reconf_at) CHECK(neo_vpx_enc_reconfigure(e, bps / 2, fps) == 0, "reconfigure");
		pic_fill(&p, i);
		const uint8_t *data = NULL;
		uint32_t flags = 99, tid = 99;
		double t0 = now_ms();
		int32_t len = neo_vpx_enc_encode(e, p.y, w, p.u, p.cw, p.v, p.cw, (int64_t)i * 1000000 / fps, i == force_at, &data, &flags, &tid);
		s.encode_ms += now_ms() - t0;
		CHECK(len >= 0, "encode frame %d: %d %s", i, len, neo_vpx_strerror(len));
		if (len <= 0) {
			s.dropped++;
			continue;
		}
		s.f[i].data = malloc((size_t)len);
		memcpy(s.f[i].data, data, (size_t)len);
		s.f[i].len = len;
		s.f[i].flags = flags;
		s.f[i].tid = tid;
		s.bytes += len;
	}
	pic_free(&p);
	neo_vpx_enc_free(e);
	return s;
}

/* Keyframes exactly at 0 and force_at, and the temporal ids restart at each. */
static void check_pattern(const stream *s, uint32_t layers, int force_at, const char *name) {
	static const uint32_t pat3[4] = { 0, 2, 1, 2 }, pat2[2] = { 0, 1 };
	int last_key = 0;
	char ids[256] = "";
	size_t o = 0;
	for (int i = 0; i < s->n; i++) {
		const frame *f = &s->f[i];
		if (f->len == 0) continue;
		int want_key = i == 0 || i == force_at;
		CHECK(!!(f->flags & NEO_VPX_FLAG_KEYFRAME) == want_key, "%s frame %d: keyframe %u, want %d", name, i,
			f->flags & NEO_VPX_FLAG_KEYFRAME, want_key);
		if (want_key) last_key = i;
		uint32_t want = layers == 3 ? pat3[(i - last_key) % 4] : layers == 2 ? pat2[(i - last_key) % 2] : 0;
		CHECK(f->tid == want, "%s frame %d: temporal %u, want %u", name, i, f->tid, want);
		if (o < sizeof ids - 4 && i >= (force_at > 4 ? force_at - 4 : 0) && i < force_at + 8)
			o += (size_t)snprintf(ids + o, sizeof ids - o, "%s%u", f->flags & NEO_VPX_FLAG_KEYFRAME ? "K" : "", f->tid);
	}
	printf("    %s: temporal ids of frames %d..%d: %s\n", name, force_at > 4 ? force_at - 4 : 0, force_at + 7, ids);
}

static void check_bitrate(const stream *s, uint32_t fps, uint32_t bps, const char *name) {
	double got = s->bytes * 8 / ((double)s->n / fps);
	printf("    %s: %.0f kbit/s for a %u kbit/s target, %d dropped, %.2f ms/frame\n", name, got / 1000, bps / 1000,
		s->dropped, s->encode_ms / s->n);
	CHECK(got > 0.5 * bps && got < 1.6 * bps, "%s: bitrate %.0f, target %u", name, got, bps);
}

/* Decode the frames whose temporal id <= max_tid; each must give a picture of
 * w x h close to the source. */
static void decode_check(neo_vpx_dec *d, const stream *s, int w, int h, uint32_t max_tid, const char *name) {
	picture p = pic_new(w, h);
	int decoded = 0;
	double min_psnr = 99;
	for (int i = 0; i < s->n; i++) {
		const frame *f = &s->f[i];
		if (f->len == 0 || f->tid > max_tid) continue;
		neo_vpx_image img;
		int32_t r = neo_vpx_dec_decode(d, f->data, (size_t)f->len, &img);
		CHECK(r == 1, "%s: decode frame %d: %d %s", name, i, r, neo_vpx_strerror(r));
		if (r != 1) continue;
		CHECK(img.width == (uint32_t)w && img.height == (uint32_t)h, "%s: frame %d is %ux%u", name, i, img.width, img.height);
		if (img.width != (uint32_t)w || img.height != (uint32_t)h) continue;
		pic_fill(&p, i);
		double q = psnr_y(&p, &img);
		if (q < min_psnr) min_psnr = q;
		decoded++;
	}
	printf("    %s: %d frames decoded, min PSNR(Y) %.1f dB\n", name, decoded, min_psnr);
	CHECK(min_psnr > 25, "%s: PSNR %.1f dB", name, min_psnr);
	pic_free(&p);
}

int main(void) {
	const uint32_t fps = 30;
	printf("    %s\n", neo_vpx_version());
	CHECK(strncmp(neo_vpx_version(), "libvpx v", 8) == 0, "version %s", neo_vpx_version());

	/* Arguments. */
	int32_t err = 0;
	CHECK(neo_vpx_enc_new(NULL, &err) == NULL && err == NEO_VPX_ERR_INVALID_ARG, "enc_new(NULL)");
	neo_vpx_enc_config bad = { sizeof bad - 4, 640, 360, 30, 500000, 1, 0, 0 };
	CHECK(neo_vpx_enc_new(&bad, &err) == NULL && err == NEO_VPX_ERR_INVALID_ARG, "enc_new(short size)");
	bad.size = sizeof bad;
	bad.temporal_layers = 4;
	CHECK(neo_vpx_enc_new(&bad, &err) == NULL && err == NEO_VPX_ERR_INVALID_ARG, "enc_new(4 layers)");
	CHECK(strcmp(neo_vpx_strerror(NEO_VPX_ERR_DECODE), "unknown error") != 0, "strerror");

	/* L1T3, L1T2 and L1T1 at 640x360, a forced keyframe at 30. */
	const int n = 60, key = 30;
	const uint32_t bps = 800000;
	stream t3 = encode(640, 360, 3, fps, bps, 0, n, key, -1);
	check_pattern(&t3, 3, key, "L1T3");
	check_bitrate(&t3, fps, bps, "L1T3");
	stream t2 = encode(640, 360, 2, fps, bps, 0, n, key, -1);
	check_pattern(&t2, 2, key, "L1T2");
	stream t1 = encode(640, 360, 1, fps, bps, 0, n, key, 45);
	check_pattern(&t1, 1, key, "L1T1");
	check_bitrate(&t1, fps, bps * 3 / 4, "L1T1 (half the bitrate from frame 45)");

	/* Decode everything, then only temporal layer 0 (dropping 1 and 2). */
	neo_vpx_dec *d = neo_vpx_dec_new(0, &err);
	CHECK(d && err == 0, "dec_new: %d", err);
	neo_vpx_dec *d0 = neo_vpx_dec_new(2, &err);
	CHECK(d0 && err == 0, "dec_new(2): %d", err);
	if (d && d0) {
		decode_check(d, &t3, 640, 360, 2, "L1T3 all frames");
		decode_check(d0, &t3, 640, 360, 0, "L1T3 T0 only");
		neo_vpx_dec_free(d0);
		CHECK(neo_vpx_dec_reset(d0 = NULL) == NEO_VPX_ERR_INVALID_ARG, "reset(NULL)");

		/* A corrupt frame fails. */
		uint8_t junk[64];
		memset(junk, 0xa5, sizeof junk);
		neo_vpx_image img;
		CHECK(neo_vpx_dec_decode(d, junk, sizeof junk, &img) < 0, "junk decodes");

		/* Reset, then a 320x180 stream: an inter frame first fails, then
		 * the stream from its keyframe decodes. */
		stream small = encode(320, 180, 3, fps, 300000, 0, 20, -1, -1);
		CHECK(neo_vpx_dec_reset(d) == 0, "reset");
		CHECK(small.f[1].len > 0 && neo_vpx_dec_decode(d, small.f[1].data, (size_t)small.f[1].len, &img) < 0,
			"an inter frame decodes after a reset");
		decode_check(d, &small, 320, 180, 2, "320x180 after a reset");
		stream_free(&small);
		neo_vpx_dec_free(d);
	}
	stream_free(&t3);
	stream_free(&t2);
	stream_free(&t1);

	/* Encode time at the default speed, threads from the size. */
	stream hd = encode(1280, 720, 3, fps, 2500000, 0, 40, -1, -1);
	stream sd = encode(640, 360, 3, fps, 800000, 0, 40, -1, -1);
	printf("    encode, speed %d, L1T3: 1280x720 %.2f ms/frame, 640x360 %.2f ms/frame\n", NEO_VPX_DEFAULT_SPEED,
		hd.encode_ms / hd.n, sd.encode_ms / sd.n);
	stream_free(&hd);
	stream_free(&sd);
	if (getenv("NEO_VPX_BENCH")) {
		for (int32_t sp = 5; sp <= 9; sp++) {
			stream b = encode(1280, 720, 3, fps, 2500000, sp, 60, -1, -1);
			neo_vpx_dec *bd = neo_vpx_dec_new(1, &err);
			picture p = pic_new(1280, 720);
			double ps = 0;
			int k = 0;
			for (int i = 0; i < b.n; i++) {
				neo_vpx_image img;
				if (b.f[i].len && neo_vpx_dec_decode(bd, b.f[i].data, (size_t)b.f[i].len, &img) == 1) {
					pic_fill(&p, i);
					ps += psnr_y(&p, &img);
					k++;
				}
			}
			printf("    speed %d 1280x720: %.2f ms/frame, %.0f kbit/s, mean PSNR(Y) %.2f dB\n", sp, b.encode_ms / b.n,
				b.bytes * 8 / ((double)b.n / fps) / 1000, k ? ps / k : 0);
			pic_free(&p);
			neo_vpx_dec_free(bd);
			stream_free(&b);
		}
	}

	if (failures) {
		fprintf(stderr, "neo_vpx_test: %d failure(s)\n", failures);
		return 1;
	}
	printf("    neo_vpx_test: ok\n");
	return 0;
}
