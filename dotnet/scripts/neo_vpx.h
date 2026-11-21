/* neovpx: a small VP9 encoder/decoder API over libvpx for the .NET clients
 * (Neo.Native's P/Invoke binding), built by dotnet/scripts/native.sh as
 * neovpx.dll / libneovpx.so / libneovpx.dylib. Only the neo_vpx_* functions
 * below are exported. Not thread-safe per object: one thread at a time on a
 * given encoder or decoder; distinct objects are independent. */
#ifndef NEO_VPX_H
#define NEO_VPX_H

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#if defined(NEO_VPX_BUILD)
#define NEO_VPX_API __declspec(dllexport)
#else
#define NEO_VPX_API __declspec(dllimport)
#endif
#else
#define NEO_VPX_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* The negative codes the functions return. */
enum neo_vpx_error {
	NEO_VPX_OK = 0,
	NEO_VPX_ERR_INVALID_ARG = -1,
	NEO_VPX_ERR_NO_MEMORY = -2,
	NEO_VPX_ERR_INIT = -3,        /* codec init failed */
	NEO_VPX_ERR_ENCODE = -4,      /* encode failed */
	NEO_VPX_ERR_DECODE = -5,      /* decode failed (corrupt frame, or not a keyframe after a reset) */
	NEO_VPX_ERR_UNSUPPORTED = -6, /* e.g. a stream that is not profile 0 8-bit 4:2:0 */
};

/* encode out_flags */
#define NEO_VPX_FLAG_KEYFRAME 0x1u

typedef struct neo_vpx_enc neo_vpx_enc;
typedef struct neo_vpx_dec neo_vpx_dec;

/* "libvpx v1.17.0": the version of the libvpx linked in; static storage. */
NEO_VPX_API const char *neo_vpx_version(void);

typedef struct neo_vpx_enc_config {
	uint32_t size;            /* sizeof(neo_vpx_enc_config); smaller is rejected */
	uint32_t width, height;   /* coded size, > 0 (odd allowed) */
	uint32_t fps;             /* > 0 */
	uint32_t bitrate_bps;     /* > 0, target bitrate of all temporal layers together */
	uint32_t temporal_layers; /* 1, 2 or 3 (L1T1, L1T2, L1T3) */
	int32_t speed;            /* VP8E_SET_CPUUSED, 1..9 (realtime: 5..9 make sense); 0: NEO_VPX_DEFAULT_SPEED */
	uint32_t threads;         /* 0: from the size (1 below 640x360, 2 up to 1280x720, 4 above), capped by the CPU count */
} neo_vpx_enc_config;

#define NEO_VPX_DEFAULT_SPEED 8

/* Profile 0, 8-bit 4:2:0, one-pass realtime (VPX_DL_REALTIME), VBR, error
 * resilience off, lag 0, no automatic keyframes (only forced ones), row-mt,
 * aq-mode 3 (cyclic refresh), frame dropping allowed, timebase 1/1000000
 * (pts in microseconds). temporal_layers > 1: VP9 SVC with one spatial layer
 * and libvpx's own pattern (0212 for 3 layers: ids 0,2,1,2,...; 0101 for 2),
 * cumulative layer bitrates 60/80/100 % (3) and 70/100 % (2) of the target.
 * The pattern restarts at every keyframe (libvpx resets its temporal layers
 * on a key frame). NULL on failure, *err (if non-NULL) a negative code. */
NEO_VPX_API neo_vpx_enc *neo_vpx_enc_new(const neo_vpx_enc_config *cfg, int32_t *err);

/* New target bitrate and frame rate (layer bitrates recomputed). 0 or a negative code. */
NEO_VPX_API int32_t neo_vpx_enc_reconfigure(neo_vpx_enc *e, uint32_t bitrate_bps, uint32_t fps);

/* Encode one I420 frame of the configured size.
 * Returns the byte length of the encoded frame (> 0), 0 when the encoder
 * produced nothing (rate control dropped it; the bitstream stays intact), or
 * a negative code. On > 0: *out_data points at the frame (owned by the
 * encoder, valid until the next call on e), *out_flags has
 * NEO_VPX_FLAG_KEYFRAME on a keyframe, *out_temporal is the frame's temporal
 * layer id (0 on a keyframe and with 1 layer). */
NEO_VPX_API int32_t neo_vpx_enc_encode(neo_vpx_enc *e,
	const uint8_t *y, int32_t y_stride, const uint8_t *u, int32_t u_stride, const uint8_t *v, int32_t v_stride,
	int64_t pts_us, uint32_t force_keyframe,
	const uint8_t **out_data, uint32_t *out_flags, uint32_t *out_temporal);

NEO_VPX_API void neo_vpx_enc_free(neo_vpx_enc *e);

/* threads 0: 1. NULL on failure, *err (if non-NULL) a negative code. */
NEO_VPX_API neo_vpx_dec *neo_vpx_dec_new(uint32_t threads, int32_t *err);

typedef struct neo_vpx_image {
	uint32_t width, height;     /* display size of the decoded frame */
	const uint8_t *planes[3];   /* Y, U, V (I420), valid until the next decode/reset/free */
	int32_t strides[3];
} neo_vpx_image;

/* Decode one VP9 frame (a superframe counts as one). Returns 1 with a
 * picture in *out, 0 when the frame decoded to no visible picture, or a
 * negative code (a corrupt frame). */
NEO_VPX_API int32_t neo_vpx_dec_decode(neo_vpx_dec *d, const uint8_t *data, size_t len, neo_vpx_image *out);

/* Drop decoder state (recreate the context): the next frame must be a keyframe. 0 or a negative code. */
NEO_VPX_API int32_t neo_vpx_dec_reset(neo_vpx_dec *d);

NEO_VPX_API void neo_vpx_dec_free(neo_vpx_dec *d);

/* A static English message for a negative code. */
NEO_VPX_API const char *neo_vpx_strerror(int32_t code);

#ifdef __cplusplus
}
#endif

#endif
