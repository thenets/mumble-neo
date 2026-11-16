/*
 * Ours, not libopus: exported, non-variadic wrappers over opus_encoder_ctl /
 * opus_decoder_ctl, built into opus.dll / libopus.dylib by
 * windows/scripts/native.sh. C# cannot call a variadic C function portably
 * (Apple arm64 passes variadic arguments on the stack), so Neo.Native binds
 * these instead. Same shapes as macos/Sources/COpus/include/neo_opus_ctl.h.
 */
#ifdef HAVE_CONFIG_H
#include "config.h" /* OPUS_BUILD, so OPUS_EXPORT exports */
#endif
#include "opus.h"

/* An encoder request that takes one opus_int32 (OPUS_SET_*_REQUEST). */
OPUS_EXPORT int neo_opus_encoder_set(OpusEncoder *enc, int request, opus_int32 value) {
	return opus_encoder_ctl(enc, request, value);
}

/* An encoder request that answers one opus_int32 (OPUS_GET_*_REQUEST). */
OPUS_EXPORT int neo_opus_encoder_get(OpusEncoder *enc, int request, opus_int32 *value) {
	return opus_encoder_ctl(enc, request, value);
}

OPUS_EXPORT int neo_opus_encoder_reset(OpusEncoder *enc) {
	return opus_encoder_ctl(enc, OPUS_RESET_STATE);
}

/* A decoder request that takes one opus_int32 (OPUS_SET_GAIN_REQUEST, ...). */
OPUS_EXPORT int neo_opus_decoder_set(OpusDecoder *dec, int request, opus_int32 value) {
	return opus_decoder_ctl(dec, request, value);
}

OPUS_EXPORT int neo_opus_decoder_get(OpusDecoder *dec, int request, opus_int32 *value) {
	return opus_decoder_ctl(dec, request, value);
}

OPUS_EXPORT int neo_opus_decoder_reset(OpusDecoder *dec) {
	return opus_decoder_ctl(dec, OPUS_RESET_STATE);
}
