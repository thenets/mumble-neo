#include <jni.h>
#include <stdint.h>
#include <stdlib.h>

#include "neo_vpx.h"
#include "opus.h"

#define MEDIA(name) Java_org_thenets_mumbleneo_nativeclient_media_NativeMedia_##name
#define OPUS_RATE 48000
#define OPUS_SAMPLES 960
#define OPUS_MAX_PACKET 1275
#define CAMERA_SKIPPED 2

JNIEXPORT jlong JNICALL MEDIA(opusEncoder)(JNIEnv *env, jobject self, jint bitrate) {
    OpusEncoder *encoder = opus_encoder_create(OPUS_RATE, 1, OPUS_APPLICATION_VOIP, NULL);
    if (encoder) {
        opus_encoder_ctl(encoder, OPUS_SET_BITRATE(bitrate));
        opus_encoder_ctl(encoder, OPUS_SET_VBR(0));
        opus_encoder_ctl(encoder, OPUS_SET_INBAND_FEC(1));
        opus_encoder_ctl(encoder, OPUS_SET_PACKET_LOSS_PERC(10));
        opus_encoder_ctl(encoder, OPUS_SET_DTX(0));
        opus_encoder_ctl(encoder, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    }
    return (jlong)(intptr_t)encoder;
}

JNIEXPORT void JNICALL MEDIA(opusBitrate)(JNIEnv *env, jobject self, jlong handle, jint bitrate) {
    opus_encoder_ctl((OpusEncoder *)(intptr_t)handle, OPUS_SET_BITRATE(bitrate));
}

JNIEXPORT jbyteArray JNICALL MEDIA(opusEncode)(JNIEnv *env, jobject self, jlong handle, jfloatArray samples) {
    float pcm[OPUS_SAMPLES];
    unsigned char packet[OPUS_MAX_PACKET];
    if ((*env)->GetArrayLength(env, samples) != OPUS_SAMPLES) return NULL;
    (*env)->GetFloatArrayRegion(env, samples, 0, OPUS_SAMPLES, pcm);
    int length = opus_encode_float((OpusEncoder *)(intptr_t)handle, pcm, OPUS_SAMPLES, packet, sizeof(packet));
    if (length < 0) return NULL;
    jbyteArray out = (*env)->NewByteArray(env, length);
    if (out) (*env)->SetByteArrayRegion(env, out, 0, length, (const jbyte *)packet);
    return out;
}

JNIEXPORT void JNICALL MEDIA(opusFreeEncoder)(JNIEnv *env, jobject self, jlong handle) {
    opus_encoder_destroy((OpusEncoder *)(intptr_t)handle);
}

JNIEXPORT jlong JNICALL MEDIA(opusDecoder)(JNIEnv *env, jobject self) {
    return (jlong)(intptr_t)opus_decoder_create(OPUS_RATE, 1, NULL);
}

JNIEXPORT jboolean JNICALL MEDIA(opusDecode)(
    JNIEnv *env, jobject self, jlong handle, jbyteArray bytes, jboolean fec, jfloatArray samples
) {
    float pcm[OPUS_SAMPLES];
    unsigned char packet[OPUS_MAX_PACKET];
    jsize length = 0;
    if ((*env)->GetArrayLength(env, samples) != OPUS_SAMPLES) return JNI_FALSE;
    if (bytes) {
        length = (*env)->GetArrayLength(env, bytes);
        if (length <= 0 || length > OPUS_MAX_PACKET) return JNI_FALSE;
        (*env)->GetByteArrayRegion(env, bytes, 0, length, (jbyte *)packet);
        if (opus_packet_get_nb_samples(packet, length, OPUS_RATE) != OPUS_SAMPLES) return JNI_FALSE;
    }
    int decoded = opus_decode_float(
        (OpusDecoder *)(intptr_t)handle, bytes ? packet : NULL, length, pcm, OPUS_SAMPLES, fec
    );
    if (decoded != OPUS_SAMPLES) return JNI_FALSE;
    (*env)->SetFloatArrayRegion(env, samples, 0, OPUS_SAMPLES, pcm);
    return JNI_TRUE;
}

JNIEXPORT void JNICALL MEDIA(opusResetDecoder)(JNIEnv *env, jobject self, jlong handle) {
    opus_decoder_ctl((OpusDecoder *)(intptr_t)handle, OPUS_RESET_STATE);
}

JNIEXPORT void JNICALL MEDIA(opusFreeDecoder)(JNIEnv *env, jobject self, jlong handle) {
    opus_decoder_destroy((OpusDecoder *)(intptr_t)handle);
}

typedef struct video_encoder {
    neo_vpx_enc *codec;
    int width, height;
    uint8_t *scaled;
} video_encoder;

static int valid_size(int width, int height) {
    return width > 0 && height > 0 && width <= 4096 && height <= 4096;
}

static int chroma_size(int luma_size) {
    return (luma_size + 1) / 2;
}

static int i420_length(int width, int height) {
    return width * height + 2 * chroma_size(width) * chroma_size(height);
}

static void scale_plane(uint8_t *dest, int dw, int dh, const uint8_t *src, int sw, int sh) {
    for (int y = 0; y < dh; ++y) {
        const uint8_t *row = src + (y * sh / dh) * sw;
        for (int x = 0; x < dw; ++x) {
            *dest++ = row[x * sw / dw];
        }
    }
}

static void scale_i420(uint8_t *dest, int dw, int dh, const uint8_t *src, int sw, int sh) {
    scale_plane(dest, dw, dh, src, sw, sh);
    dest += dw * dh;
    src += sw * sh;
    dw = chroma_size(dw);
    dh = chroma_size(dh);
    sw = chroma_size(sw);
    sh = chroma_size(sh);
    scale_plane(dest, dw, dh, src, sw, sh);
    scale_plane(dest + dw * dh, dw, dh, src + sw * sh, sw, sh);
}

JNIEXPORT jlong JNICALL MEDIA(vp9Encoder)(
    JNIEnv *env, jobject self, jint width, jint height, jint fps, jint bitrate, jint temporal
) {
    if (!valid_size(width, height)) return 0;
    video_encoder *encoder = calloc(1, sizeof(*encoder));
    if (!encoder) return 0;
    neo_vpx_enc_config config = {
        .size = sizeof(config), .width = width, .height = height,
        .fps = fps, .bitrate_bps = bitrate, .temporal_layers = temporal,
    };
    encoder->codec = neo_vpx_enc_new(&config, NULL);
    encoder->scaled = malloc((size_t)i420_length(width, height));
    if (!encoder->codec || !encoder->scaled) {
        neo_vpx_enc_free(encoder->codec);
        free(encoder->scaled);
        free(encoder);
        return 0;
    }
    encoder->width = width;
    encoder->height = height;
    return (jlong)(intptr_t)encoder;
}

JNIEXPORT jboolean JNICALL MEDIA(vp9Reconfigure)(
    JNIEnv *env, jobject self, jlong handle, jint fps, jint bitrate
) {
    video_encoder *encoder = (video_encoder *)(intptr_t)handle;
    return neo_vpx_enc_reconfigure(encoder->codec, bitrate, fps) == NEO_VPX_OK;
}

JNIEXPORT jobject JNICALL MEDIA(vp9Encode)(
    JNIEnv *env, jobject self, jlong handle, jbyteArray i420, jint width, jint height, jlong pts, jboolean keyframe
) {
    if (!valid_size(width, height) || (*env)->GetArrayLength(env, i420) != i420_length(width, height)) return NULL;
    video_encoder *encoder = (video_encoder *)(intptr_t)handle;
    const int dw = encoder->width, dh = encoder->height;
    uint8_t *input = (uint8_t *)(*env)->GetByteArrayElements(env, i420, NULL);
    if (!input) return NULL;
    const uint8_t *plane = input;
    if (width != dw || height != dh) {
        scale_i420(encoder->scaled, dw, dh, input, width, height);
        plane = encoder->scaled;
    }
    const int cw = chroma_size(dw), ch = chroma_size(dh);
    const uint8_t *data = NULL;
    uint32_t flags = 0, temporal = 0;
    int length = neo_vpx_enc_encode(encoder->codec, plane, dw, plane + dw * dh, cw,
        plane + dw * dh + cw * ch, cw, pts, keyframe, &data, &flags, &temporal);
    (*env)->ReleaseByteArrayElements(env, i420, (jbyte *)input, JNI_ABORT);
    if (length < 0) return NULL;
    jbyteArray bytes = (*env)->NewByteArray(env, length);
    if (!bytes) return NULL;
    if (length) (*env)->SetByteArrayRegion(env, bytes, 0, length, (const jbyte *)data);
    jclass packet = (*env)->FindClass(env, "org/thenets/mumbleneo/nativeclient/media/NativeVideoPacket");
    if (!packet) return NULL;
    jmethodID constructor = (*env)->GetMethodID(env, packet, "<init>", "(II[B)V");
    if (!constructor) return NULL;
    return (*env)->NewObject(env, packet, constructor, length ? (jint)flags : CAMERA_SKIPPED, (jint)temporal, bytes);
}

JNIEXPORT void JNICALL MEDIA(vp9FreeEncoder)(JNIEnv *env, jobject self, jlong handle) {
    video_encoder *encoder = (video_encoder *)(intptr_t)handle;
    neo_vpx_enc_free(encoder->codec);
    free(encoder->scaled);
    free(encoder);
}

static unsigned clamp_8(int value) {
    if (value < 0) return 0;
    return value > 255 ? 255 : (unsigned)value;
}

static void argb(jint *out, int dw, int dh, const neo_vpx_image *img, int mirror) {
    for (int y = 0; y < dh; ++y) {
        int sy = y * (int)img->height / dh;
        const uint8_t *yp = img->planes[0] + sy * img->strides[0];
        const uint8_t *up = img->planes[1] + (sy / 2) * img->strides[1];
        const uint8_t *vp = img->planes[2] + (sy / 2) * img->strides[2];
        for (int x = 0; x < dw; ++x) {
            int sx = (mirror ? dw - 1 - x : x) * (int)img->width / dw;
            int luma = 298 * (yp[sx] - 16);
            int u = up[sx / 2] - 128, v = vp[sx / 2] - 128;
            unsigned r = clamp_8((luma + 409 * v + 128) >> 8);
            unsigned g = clamp_8((luma - 100 * u - 208 * v + 128) >> 8);
            unsigned b = clamp_8((luma + 516 * u + 128) >> 8);
            *out++ = (jint)(0xff000000u | (r << 16) | (g << 8) | b);
        }
    }
}

JNIEXPORT jlong JNICALL MEDIA(vp9Decoder)(JNIEnv *env, jobject self) {
    return (jlong)(intptr_t)neo_vpx_dec_new(2, NULL);
}

JNIEXPORT jint JNICALL MEDIA(vp9Decode)(
    JNIEnv *env, jobject self, jlong handle, jbyteArray bytes, jint width, jint height, jintArray pixels
) {
    if (!valid_size(width, height) || (*env)->GetArrayLength(env, pixels) != width * height) return -1;
    int length = (*env)->GetArrayLength(env, bytes);
    if (!length) return -1;
    jbyte *data = (*env)->GetByteArrayElements(env, bytes, NULL);
    if (!data) return -1;
    neo_vpx_image img;
    int result = neo_vpx_dec_decode((neo_vpx_dec *)(intptr_t)handle, (uint8_t *)data, length, &img);
    (*env)->ReleaseByteArrayElements(env, bytes, data, JNI_ABORT);
    if (result != 1) return result;
    if (img.width != (uint32_t)width || img.height != (uint32_t)height) return -1;
    jint *out = (*env)->GetIntArrayElements(env, pixels, NULL);
    if (!out) return -1;
    argb(out, width, height, &img, 0);
    (*env)->ReleaseIntArrayElements(env, pixels, out, 0);
    return 1;
}

JNIEXPORT void JNICALL MEDIA(vp9FreeDecoder)(JNIEnv *env, jobject self, jlong handle) {
    neo_vpx_dec_free((neo_vpx_dec *)(intptr_t)handle);
}

JNIEXPORT void JNICALL MEDIA(preview)(
    JNIEnv *env, jobject self, jbyteArray i420, jint width, jint height, jint dw, jint dh, jintArray pixels
) {
    if (!valid_size(width, height) || !valid_size(dw, dh)
        || (*env)->GetArrayLength(env, i420) != i420_length(width, height)
        || (*env)->GetArrayLength(env, pixels) != dw * dh) return;
    uint8_t *input = (uint8_t *)(*env)->GetByteArrayElements(env, i420, NULL);
    if (!input) return;
    jint *out = (*env)->GetIntArrayElements(env, pixels, NULL);
    int cw = chroma_size(width);
    neo_vpx_image img = {
        .width = width, .height = height,
        .planes = {input, input + width * height, input + width * height + cw * chroma_size(height)},
        .strides = {width, cw, cw},
    };
    if (out) {
        argb(out, dw, dh, &img, 1);
        (*env)->ReleaseIntArrayElements(env, pixels, out, 0);
    }
    (*env)->ReleaseByteArrayElements(env, i420, (jbyte *)input, JNI_ABORT);
}

static int pack_plane(
    JNIEnv *env, jobject buffer, uint8_t *dst,
    int x0, int y0, int width, int height, int row_stride, int pixel_stride, int rotation
) {
    const uint8_t *src = (*env)->GetDirectBufferAddress(env, buffer);
    jlong length = (*env)->GetDirectBufferCapacity(env, buffer);
    if (!src || row_stride <= 0 || pixel_stride <= 0 ||
        (jlong)(y0 + height - 1) * row_stride + (jlong)(x0 + width - 1) * pixel_stride >= length) return 0;
    src += y0 * row_stride + x0 * pixel_stride;
    switch (rotation) {
    case 0:
        for (int y = 0; y < height; ++y)
            for (int x = 0; x < width; ++x)
                *dst++ = src[y * row_stride + x * pixel_stride];
        break;
    case 90:
        for (int x = 0; x < width; ++x)
            for (int y = height - 1; y >= 0; --y)
                *dst++ = src[y * row_stride + x * pixel_stride];
        break;
    case 180:
        for (int y = height - 1; y >= 0; --y)
            for (int x = width - 1; x >= 0; --x)
                *dst++ = src[y * row_stride + x * pixel_stride];
        break;
    case 270:
        for (int x = width - 1; x >= 0; --x)
            for (int y = 0; y < height; ++y)
                *dst++ = src[y * row_stride + x * pixel_stride];
        break;
    default:
        return 0;
    }
    return 1;
}

JNIEXPORT jboolean JNICALL MEDIA(cameraI420)(
    JNIEnv *env, jobject self,
    jobject y, jint yr, jint yp, jobject u, jint ur, jint up, jobject v, jint vr, jint vp,
    jint x, jint top, jint width, jint height, jint rotation, jbyteArray out
) {
    if (!valid_size(width, height) || x < 0 || top < 0
        || (*env)->GetArrayLength(env, out) != i420_length(width, height)) return JNI_FALSE;
    uint8_t *dst = (uint8_t *)(*env)->GetByteArrayElements(env, out, NULL);
    if (!dst) return JNI_FALSE;
    int cw = chroma_size(width), ch = chroma_size(height);
    int ok = pack_plane(env, y, dst, x, top, width, height, yr, yp, rotation)
        && pack_plane(env, u, dst + width * height, x / 2, top / 2, cw, ch, ur, up, rotation)
        && pack_plane(env, v, dst + width * height + cw * ch, x / 2, top / 2, cw, ch, vr, vp, rotation);
    (*env)->ReleaseByteArrayElements(env, out, (jbyte *)dst, ok ? 0 : JNI_ABORT);
    return ok;
}

#include "rnnoise.h"

JNIEXPORT jlong JNICALL MEDIA(denoiser)(JNIEnv *env, jobject self) {
    return (jlong)(intptr_t)rnnoise_create(NULL);
}

JNIEXPORT jfloat JNICALL MEDIA(denoise)(JNIEnv *env, jobject self, jlong handle, jfloatArray samples) {
    enum { BLOCK = OPUS_SAMPLES / 2 };
    float pcm[OPUS_SAMPLES];
    if ((*env)->GetArrayLength(env, samples) != OPUS_SAMPLES) return -1;
    (*env)->GetFloatArrayRegion(env, samples, 0, OPUS_SAMPLES, pcm);
    DenoiseState *state = (DenoiseState *)(intptr_t)handle;
    for (int i = 0; i < OPUS_SAMPLES; ++i) pcm[i] *= 32768.0f;
    float first = rnnoise_process_frame(state, pcm, pcm);
    float second = rnnoise_process_frame(state, pcm + BLOCK, pcm + BLOCK);
    for (int i = 0; i < OPUS_SAMPLES; ++i) pcm[i] /= 32768.0f;
    (*env)->SetFloatArrayRegion(env, samples, 0, OPUS_SAMPLES, pcm);
    return first > second ? first : second;
}

JNIEXPORT void JNICALL MEDIA(freeDenoiser)(JNIEnv *env, jobject self, jlong handle) {
    rnnoise_destroy((DenoiseState *)(intptr_t)handle);
}
