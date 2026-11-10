/* libopus build configuration for the COpus SwiftPM target (ours, not from
 * the tarball; macos/scripts/vendor-opus.sh leaves it alone).
 *
 * A float build with portable C only: no x86 SSE/AVX and no ARM NEON/asm
 * paths and no run-time CPU detection, so the same sources compile for arm64
 * and x86_64 without per-architecture files. clang auto-vectorises the hot
 * loops well enough for one 20 ms voice frame at a time. No DNN features
 * (DRED, OSCE, deep PLC), no custom modes. Package.swift defines
 * HAVE_CONFIG_H so the sources include this file.
 */
#ifndef COPUS_CONFIG_H
#define COPUS_CONFIG_H

#define OPUS_BUILD 1

/* C99 variable-length arrays for the scratch buffers (stack_alloc.h). */
#define VAR_ARRAYS 1

#define HAVE_LRINT 1
#define HAVE_LRINTF 1
#define HAVE_STDINT_H 1
#define HAVE_INTTYPES_H 1
#define HAVE_STDLIB_H 1
#define HAVE_STRING_H 1
#define HAVE_STDIO_H 1
#define HAVE_UNISTD_H 1
#define STDC_HEADERS 1

#define PACKAGE_NAME "opus"
#define PACKAGE_VERSION "1.5.2"
#define PACKAGE_STRING "opus 1.5.2"

#endif /* COPUS_CONFIG_H */
