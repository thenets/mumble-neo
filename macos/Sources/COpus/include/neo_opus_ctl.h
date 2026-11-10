/*
 * Ours, not libopus: typed wrappers over the variadic opus_encoder_ctl /
 * opus_decoder_ctl, which Swift cannot call. Static inline, so no extra
 * object file; macos/scripts/vendor-opus.sh leaves this file alone.
 */
#ifndef NEO_OPUS_CTL_H
#define NEO_OPUS_CTL_H

#include "opus.h"

/* An encoder request that takes one opus_int32 (OPUS_SET_*_REQUEST). */
static inline int neo_opus_encoder_set(OpusEncoder *enc, int request, opus_int32 value) {
	return opus_encoder_ctl(enc, request, value);
}

/* An encoder request that answers one opus_int32 (OPUS_GET_*_REQUEST). */
static inline int neo_opus_encoder_get(OpusEncoder *enc, int request, opus_int32 *value) {
	return opus_encoder_ctl(enc, request, value);
}

static inline int neo_opus_encoder_reset(OpusEncoder *enc) {
	return opus_encoder_ctl(enc, OPUS_RESET_STATE);
}

static inline int neo_opus_decoder_get(OpusDecoder *dec, int request, opus_int32 *value) {
	return opus_decoder_ctl(dec, request, value);
}

static inline int neo_opus_decoder_reset(OpusDecoder *dec) {
	return opus_decoder_ctl(dec, OPUS_RESET_STATE);
}

#endif
