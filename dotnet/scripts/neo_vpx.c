/* neovpx: the C shim neo_vpx.h promises, over libvpx's VP9 encoder and
 * decoder. Built and linked with libvpx.a into one shared library by
 * dotnet/scripts/native.sh; libvpx itself is compiled with hidden
 * visibility, so the neo_vpx_* functions are the only exports. */
#define NEO_VPX_BUILD 1
#include "neo_vpx.h"

#include <limits.h>
#include <stdlib.h>
#include <string.h>

#include "vpx/vp8cx.h"
#include "vpx/vp8dx.h"
#include "vpx/vpx_decoder.h"
#include "vpx/vpx_encoder.h"
#include "vpx_version.h" /* generated in libvpx's build directory */

#if defined(_WIN32)
#include <windows.h>
#else
#include <unistd.h>
#endif

struct neo_vpx_enc {
	vpx_codec_ctx_t ctx;
	vpx_codec_enc_cfg_t cfg;
	uint32_t width, height, fps, layers;
	uint8_t *buf; /* the last frame's packets, concatenated */
	size_t buf_cap;
};

struct neo_vpx_dec {
	vpx_codec_ctx_t ctx;
	uint32_t threads;
	int ready; /* ctx initialized */
};

const char *neo_vpx_version(void) { return "libvpx " VERSION_STRING_NOSP; }

const char *neo_vpx_strerror(int32_t code) {
	switch (code) {
	case NEO_VPX_OK: return "ok";
	case NEO_VPX_ERR_INVALID_ARG: return "invalid argument";
	case NEO_VPX_ERR_NO_MEMORY: return "out of memory";
	case NEO_VPX_ERR_INIT: return "codec init failed";
	case NEO_VPX_ERR_ENCODE: return "encode failed";
	case NEO_VPX_ERR_DECODE: return "decode failed (corrupt frame, or no keyframe yet)";
	case NEO_VPX_ERR_UNSUPPORTED: return "unsupported";
	default: return "unknown error";
	}
}

static int cpu_count(void) {
#if defined(_WIN32)
	SYSTEM_INFO si;
	GetSystemInfo(&si);
	return si.dwNumberOfProcessors > 0 ? (int)si.dwNumberOfProcessors : 1;
#else
	long n = sysconf(_SC_NPROCESSORS_ONLN);
	return n > 0 ? (int)n : 1;
#endif
}

static unsigned pick_threads(uint32_t want, uint32_t w, uint32_t h) {
	unsigned n = want;
	if (n == 0) {
		uint64_t px = (uint64_t)w * h;
		n = px < 640u * 360u ? 1 : px <= 1280u * 720u ? 2 : 4;
	}
	int cpus = cpu_count();
	if (n > (unsigned)cpus) n = (unsigned)cpus;
	if (n > 16) n = 16;
	return n ? n : 1;
}

/* Rate control and layer bitrates of cfg from the total bitrate. */
static void set_bitrate(vpx_codec_enc_cfg_t *cfg, uint32_t layers, uint32_t bitrate_bps) {
	static const unsigned pct3[3] = { 60, 80, 100 }, pct2[2] = { 70, 100 };
	unsigned kbps = (bitrate_bps + 500) / 1000;
	if (kbps < 1) kbps = 1;
	cfg->rc_target_bitrate = kbps;
	for (uint32_t i = 0; i < layers && layers > 1; i++) {
		unsigned pct = layers == 3 ? pct3[i] : pct2[i];
		unsigned l = (unsigned)((uint64_t)kbps * pct / 100);
		if (l < 1) l = 1;
		cfg->ts_target_bitrate[i] = l;
		cfg->layer_target_bitrate[i] = l;
	}
}

neo_vpx_enc *neo_vpx_enc_new(const neo_vpx_enc_config *c, int32_t *err) {
	int32_t code = NEO_VPX_ERR_INVALID_ARG;
	neo_vpx_enc *e = NULL;
	if (!c || c->size < sizeof(neo_vpx_enc_config) || c->width == 0 || c->height == 0 ||
		c->width > 16384 || c->height > 16384 || c->fps == 0 || c->bitrate_bps == 0 ||
		c->temporal_layers < 1 || c->temporal_layers > 3 || c->speed < 0 || c->speed > 9)
		goto fail;
	code = NEO_VPX_ERR_NO_MEMORY;
	e = calloc(1, sizeof *e);
	if (!e) goto fail;
	e->width = c->width;
	e->height = c->height;
	e->fps = c->fps;
	e->layers = c->temporal_layers;

	code = NEO_VPX_ERR_INIT;
	vpx_codec_enc_cfg_t *cfg = &e->cfg;
	if (vpx_codec_enc_config_default(vpx_codec_vp9_cx(), cfg, 0) != VPX_CODEC_OK) goto fail;
	cfg->g_profile = 0;
	cfg->g_bit_depth = VPX_BITS_8;
	cfg->g_input_bit_depth = 8;
	cfg->g_w = c->width;
	cfg->g_h = c->height;
	cfg->g_timebase.num = 1;
	cfg->g_timebase.den = 1000000;
	cfg->g_threads = pick_threads(c->threads, c->width, c->height);
	cfg->g_pass = VPX_RC_ONE_PASS;
	cfg->g_lag_in_frames = 0;
	/* With temporal layers, error resilient mode (as WebRTC does for VP9
	 * SVC): libvpx's SVC codes every layer with frame context 0 and frames
	 * predict motion vectors from the previous frame, so without it a T0
	 * frame depends on the T1/T2 frames before it and they are not
	 * droppable. Error resilience resets the entropy context and turns off
	 * the previous-frame MVs on every frame. */
	cfg->g_error_resilient = c->temporal_layers > 1 ? VPX_ERROR_RESILIENT_DEFAULT : 0;
	cfg->rc_end_usage = VPX_VBR;
	cfg->rc_resize_allowed = 0;
	cfg->rc_dropframe_thresh = 30;
	cfg->rc_min_quantizer = 2;
	cfg->rc_max_quantizer = 52;
	cfg->rc_undershoot_pct = 50;
	cfg->rc_overshoot_pct = 50;
	cfg->rc_buf_initial_sz = 500;
	cfg->rc_buf_optimal_sz = 600;
	cfg->rc_buf_sz = 1000;
	cfg->kf_mode = VPX_KF_DISABLED;
	cfg->kf_min_dist = cfg->kf_max_dist = 0;
	cfg->ss_number_layers = 1;
	cfg->ts_number_layers = c->temporal_layers;
	if (c->temporal_layers == 3) {
		cfg->temporal_layering_mode = VP9E_TEMPORAL_LAYERING_MODE_0212;
		cfg->ts_rate_decimator[0] = 4;
		cfg->ts_rate_decimator[1] = 2;
		cfg->ts_rate_decimator[2] = 1;
		cfg->ts_periodicity = 4;
		cfg->ts_layer_id[0] = 0;
		cfg->ts_layer_id[1] = 2;
		cfg->ts_layer_id[2] = 1;
		cfg->ts_layer_id[3] = 2;
	} else if (c->temporal_layers == 2) {
		cfg->temporal_layering_mode = VP9E_TEMPORAL_LAYERING_MODE_0101;
		cfg->ts_rate_decimator[0] = 2;
		cfg->ts_rate_decimator[1] = 1;
		cfg->ts_periodicity = 2;
		cfg->ts_layer_id[0] = 0;
		cfg->ts_layer_id[1] = 1;
	} else {
		cfg->temporal_layering_mode = VP9E_TEMPORAL_LAYERING_MODE_NOLAYERING;
		cfg->ts_rate_decimator[0] = 1;
	}
	set_bitrate(cfg, e->layers, c->bitrate_bps);

	if (vpx_codec_enc_init(&e->ctx, vpx_codec_vp9_cx(), cfg, 0) != VPX_CODEC_OK) goto fail;

	int speed = c->speed ? c->speed : NEO_VPX_DEFAULT_SPEED;
	int tile_log2 = 0;
	while ((1u << (tile_log2 + 1)) <= cfg->g_threads) tile_log2++;
	int ok = vpx_codec_control(&e->ctx, VP8E_SET_CPUUSED, speed) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_ROW_MT, 1) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_TILE_COLUMNS, tile_log2) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_AQ_MODE, 3) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_FRAME_PARALLEL_DECODING, 0) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_NOISE_SENSITIVITY, 0) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP9E_SET_TUNE_CONTENT, VP9E_CONTENT_DEFAULT) == VPX_CODEC_OK &&
		vpx_codec_control(&e->ctx, VP8E_SET_MAX_INTRA_BITRATE_PCT, 900) == VPX_CODEC_OK;
	if (ok && e->layers > 1) {
		vpx_svc_extra_cfg_t svc;
		memset(&svc, 0, sizeof svc);
		for (uint32_t i = 0; i < e->layers; i++) {
			svc.max_quantizers[i] = (int)cfg->rc_max_quantizer;
			svc.min_quantizers[i] = (int)cfg->rc_min_quantizer;
		}
		svc.scaling_factor_num[0] = svc.scaling_factor_den[0] = 1;
		svc.temporal_layering_mode = cfg->temporal_layering_mode;
		ok = vpx_codec_control(&e->ctx, VP9E_SET_SVC, 1) == VPX_CODEC_OK &&
			vpx_codec_control(&e->ctx, VP9E_SET_SVC_PARAMETERS, &svc) == VPX_CODEC_OK;
	}
	if (!ok) {
		vpx_codec_destroy(&e->ctx);
		goto fail;
	}
	if (err) *err = NEO_VPX_OK;
	return e;
fail:
	free(e);
	if (err) *err = code;
	return NULL;
}

int32_t neo_vpx_enc_reconfigure(neo_vpx_enc *e, uint32_t bitrate_bps, uint32_t fps) {
	if (!e || bitrate_bps == 0 || fps == 0) return NEO_VPX_ERR_INVALID_ARG;
	vpx_codec_enc_cfg_t cfg = e->cfg;
	set_bitrate(&cfg, e->layers, bitrate_bps);
	if (vpx_codec_enc_config_set(&e->ctx, &cfg) != VPX_CODEC_OK) return NEO_VPX_ERR_ENCODE;
	e->cfg = cfg;
	/* The encoder follows the frame rate from the timestamps; fps gives the
	 * duration passed with each frame. */
	e->fps = fps;
	return NEO_VPX_OK;
}

static int append(neo_vpx_enc *e, size_t at, const void *p, size_t n) {
	if (at + n > e->buf_cap) {
		size_t cap = e->buf_cap ? e->buf_cap : 64 * 1024;
		while (cap < at + n) cap *= 2;
		uint8_t *b = realloc(e->buf, cap);
		if (!b) return 0;
		e->buf = b;
		e->buf_cap = cap;
	}
	memcpy(e->buf + at, p, n);
	return 1;
}

int32_t neo_vpx_enc_encode(neo_vpx_enc *e,
	const uint8_t *y, int32_t y_stride, const uint8_t *u, int32_t u_stride, const uint8_t *v, int32_t v_stride,
	int64_t pts_us, uint32_t force_keyframe,
	const uint8_t **out_data, uint32_t *out_flags, uint32_t *out_temporal) {
	if (!e || !y || !u || !v || !out_data || !out_flags || !out_temporal || pts_us < 0) return NEO_VPX_ERR_INVALID_ARG;
	if (y_stride < (int32_t)e->width || u_stride < (int32_t)((e->width + 1) / 2) ||
		v_stride < (int32_t)((e->width + 1) / 2))
		return NEO_VPX_ERR_INVALID_ARG;
	*out_data = NULL;
	*out_flags = 0;
	*out_temporal = 0;

	vpx_image_t img;
	if (!vpx_img_wrap(&img, VPX_IMG_FMT_I420, e->width, e->height, 1, (unsigned char *)y)) return NEO_VPX_ERR_INVALID_ARG;
	img.planes[VPX_PLANE_Y] = (unsigned char *)y;
	img.planes[VPX_PLANE_U] = (unsigned char *)u;
	img.planes[VPX_PLANE_V] = (unsigned char *)v;
	img.stride[VPX_PLANE_Y] = y_stride;
	img.stride[VPX_PLANE_U] = u_stride;
	img.stride[VPX_PLANE_V] = v_stride;

	unsigned long duration = 1000000ul / e->fps;
	if (duration == 0) duration = 1;
	vpx_enc_frame_flags_t flags = force_keyframe ? VPX_EFLAG_FORCE_KF : 0;
	if (vpx_codec_encode(&e->ctx, &img, pts_us, duration, flags, VPX_DL_REALTIME) != VPX_CODEC_OK)
		return NEO_VPX_ERR_ENCODE;

	size_t len = 0;
	uint32_t out = 0;
	vpx_codec_iter_t iter = NULL;
	const vpx_codec_cx_pkt_t *pkt;
	while ((pkt = vpx_codec_get_cx_data(&e->ctx, &iter)) != NULL) {
		if (pkt->kind != VPX_CODEC_CX_FRAME_PKT) continue;
		if (!append(e, len, pkt->data.frame.buf, pkt->data.frame.sz)) return NEO_VPX_ERR_NO_MEMORY;
		len += pkt->data.frame.sz;
		if (pkt->data.frame.flags & VPX_FRAME_IS_KEY) out |= NEO_VPX_FLAG_KEYFRAME;
	}
	if (len == 0) return 0;
	if (len > INT32_MAX) return NEO_VPX_ERR_ENCODE;

	uint32_t tid = 0;
	if (e->layers > 1 && !(out & NEO_VPX_FLAG_KEYFRAME)) {
		vpx_svc_layer_id_t id;
		memset(&id, 0, sizeof id);
		if (vpx_codec_control(&e->ctx, VP9E_GET_SVC_LAYER_ID, &id) != VPX_CODEC_OK) return NEO_VPX_ERR_ENCODE;
		tid = id.temporal_layer_id > 0 ? (uint32_t)id.temporal_layer_id : 0;
	}
	*out_data = e->buf;
	*out_flags = out;
	*out_temporal = tid;
	return (int32_t)len;
}

void neo_vpx_enc_free(neo_vpx_enc *e) {
	if (!e) return;
	vpx_codec_destroy(&e->ctx);
	free(e->buf);
	free(e);
}

static int32_t dec_init(neo_vpx_dec *d) {
	vpx_codec_dec_cfg_t cfg;
	memset(&cfg, 0, sizeof cfg);
	cfg.threads = d->threads;
	if (vpx_codec_dec_init(&d->ctx, vpx_codec_vp9_dx(), &cfg, 0) != VPX_CODEC_OK) return NEO_VPX_ERR_INIT;
	d->ready = 1;
	return NEO_VPX_OK;
}

neo_vpx_dec *neo_vpx_dec_new(uint32_t threads, int32_t *err) {
	neo_vpx_dec *d = calloc(1, sizeof *d);
	if (!d) {
		if (err) *err = NEO_VPX_ERR_NO_MEMORY;
		return NULL;
	}
	d->threads = threads ? (threads > 16 ? 16 : threads) : 1;
	int32_t code = dec_init(d);
	if (code != NEO_VPX_OK) {
		free(d);
		if (err) *err = code;
		return NULL;
	}
	if (err) *err = NEO_VPX_OK;
	return d;
}

int32_t neo_vpx_dec_decode(neo_vpx_dec *d, const uint8_t *data, size_t len, neo_vpx_image *out) {
	if (!d || !data || len == 0 || len > UINT_MAX || !out) return NEO_VPX_ERR_INVALID_ARG;
	memset(out, 0, sizeof *out);
	if (!d->ready) {
		int32_t code = dec_init(d);
		if (code != NEO_VPX_OK) return code;
	}
	if (vpx_codec_decode(&d->ctx, data, (unsigned int)len, NULL, 0) != VPX_CODEC_OK) return NEO_VPX_ERR_DECODE;
	vpx_codec_iter_t iter = NULL;
	vpx_image_t *img, *last = NULL;
	while ((img = vpx_codec_get_frame(&d->ctx, &iter)) != NULL) last = img;
	if (!last) return 0;
	if (last->fmt != VPX_IMG_FMT_I420 || last->bit_depth != 8) return NEO_VPX_ERR_UNSUPPORTED;
	out->width = last->d_w;
	out->height = last->d_h;
	for (int i = 0; i < 3; i++) {
		out->planes[i] = last->planes[i];
		out->strides[i] = last->stride[i];
	}
	return 1;
}

int32_t neo_vpx_dec_reset(neo_vpx_dec *d) {
	if (!d) return NEO_VPX_ERR_INVALID_ARG;
	if (d->ready) vpx_codec_destroy(&d->ctx);
	d->ready = 0;
	return dec_init(d);
}

void neo_vpx_dec_free(neo_vpx_dec *d) {
	if (!d) return;
	if (d->ready) vpx_codec_destroy(&d->ctx);
	free(d);
}
