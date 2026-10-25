// The exports the Go side of internal/opusnorm calls, around libopus 1.5.
//
// libopus's own entry points are mostly usable as they are; the ones that
// are not are the variadic ctl functions (WebAssembly passes the variadic
// part through a pointer, which a host cannot build portably) and the
// constructors that report errors through an out pointer. This file wraps
// those, and nothing else. scripts/build-opus-wasm.sh compiles it with
// libopus into opus.wasm.
#include <stdlib.h>
#include "opus.h"

// 48 kHz is the only rate the voice protocol uses.
#define RATE 48000

OpusEncoder *ne_encoder_create(int channels, int application) {
  int err = OPUS_OK;
  OpusEncoder *st = opus_encoder_create(RATE, channels, application, &err);
  return err == OPUS_OK ? st : NULL;
}

// Every encoder ctl the Go side uses takes one opus_int32 argument (the
// OPUS_SET_* requests) or none (OPUS_RESET_STATE, which ignores it).
int ne_encoder_ctl(OpusEncoder *st, int request, int value) {
  if (request == OPUS_RESET_STATE) return opus_encoder_ctl(st, OPUS_RESET_STATE);
  return opus_encoder_ctl(st, request, (opus_int32)value);
}

OpusDecoder *ne_decoder_create(int channels) {
  int err = OPUS_OK;
  OpusDecoder *st = opus_decoder_create(RATE, channels, &err);
  return err == OPUS_OK ? st : NULL;
}

int ne_decoder_reset(OpusDecoder *st) {
  return opus_decoder_ctl(st, OPUS_RESET_STATE);
}

// The hardening checks (ENABLE_HARDENING) end here instead of in libopus's
// fprintf-and-abort, so the module needs no stdio: a trap is an error from
// the call on the Go side, which then discards the instance.
void celt_fatal(const char *str, const char *file, int line) {
  (void)str;
  (void)file;
  (void)line;
  __builtin_trap();
}
