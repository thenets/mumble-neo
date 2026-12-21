/* Private watch transport ABI. Link neo-ffi with --no-default-features. */
#ifndef NEO_WATCH_HOST_H
#define NEO_WATCH_HOST_H

#ifndef LIBNEO_H
#include "libneo.h"
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define NEO_WATCH_DISCOVER 1
#define NEO_WATCH_OPEN 2
#define NEO_WATCH_SEND 3
#define NEO_WATCH_RECEIVE 4

#define NEO_WATCH_OK 0
#define NEO_WATCH_CONNECTION (-1)
#define NEO_WATCH_PROTOCOL (-2)
#define NEO_WATCH_INVALID_INFO (-3)
#define NEO_WATCH_UNTRUSTED (-4)
#define NEO_WATCH_PIN_MISMATCH (-5)
/* Positive result statuses 100 through 599 are HTTP error responses. */

typedef struct {
    int32_t kind;
    uint64_t id;
    uint64_t socket;        /* For OPEN this equals id. Zero for DISCOVER. */
    const char *info_url;   /* HTTPS on DISCOVER and OPEN. */
    const char *relay_url;  /* WSS on OPEN. */
    const uint8_t *pins;    /* pin_count consecutive 32-byte SHA-256 digests. */
    size_t pin_count;
    const uint8_t *data;    /* One binary message on SEND. */
    size_t data_len;
} neo_watch_request;

typedef struct {
    int32_t status;
    const uint8_t *data;    /* Info JSON, received message, or untrusted leaf DER. */
    size_t data_len;
    const char *message;    /* Optional UTF-8 error detail. */
    const uint8_t *sha256;  /* 32 bytes for UNTRUSTED and PIN_MISMATCH. */
} neo_watch_result;

typedef struct {
    void *context;
    void (*start)(void *context, const neo_watch_request *request);
    void (*cancel)(void *context, uint64_t request);
    void (*close)(void *context, uint64_t socket);
    void (*release)(void *context);
} neo_watch_host_callbacks;

/* All four host callbacks are required. When the table is valid, Rust adopts
 * context even on constructor failure and calls release once. It copies both
 * tables. Host callbacks can run concurrently and must return promptly. Copy
 * request inputs before returning from start. Close must also prevent an OPEN
 * still in flight for that socket from publishing a socket after close. Cancel
 * and close must tolerate completion races. Async host work must keep its
 * own context reference if it can outlive release. */
neo_handle neo_watch_client_new(const uint8_t *cfg_pb, size_t cfg_len,
                               const neo_callbacks *callbacks,
                               const neo_watch_host_callbacks *host);

/* May be called from start itself or any worker. Rust copies result data during
 * the call and ignores completions after cancellation or prior completion. */
void neo_watch_complete(uint64_t request, const neo_watch_result *result);

#ifdef __cplusplus
}
#endif
#endif
