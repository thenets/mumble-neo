# WebSocket upgrade: Go and Rust compared

`scripts/rust-port/ws-handshake-parity.sh` sends the same upgrade requests to
the Go server (`server/internal/transport/relay.go`, which hands the headers to
its WebSocket library) and to the Rust server (`core/neo-server/src/relay.rs`)
and compares the whole answer: status, every header but `Date`, `Connection`
and `Alt-Svc`, and the body. 62 cases in three groups: malformed keys and
versions one at a time, several faults at once, and a burst of malformed keys
against the per-IP rate (2 per second, burst 10).

## The order Go checks in

1. Method `GET`, `Connection: upgrade`, `Upgrade: websocket`: else 400
   `WebSocket only`.
2. Subprotocol `neo.v1` offered: else 400.
3. Server shutting down: 503.
4. Origin: 403.
5. Per-IP rate: 429 (a token is spent here).
6. Unauthenticated-session slot: 503 when none is free (a slot is taken here).
7. The WebSocket library, last of all, with the slot given back if it refuses:
   - `Sec-WebSocket-Version`: the first header, trimmed, must be `13`; else
     400 `unsupported WebSocket protocol version (only 13 is supported): "<v>"`
     with `Sec-WebSocket-Version: 13`.
   - `Sec-WebSocket-Key` repeated (even with equal values, even when one is
     empty): 400 `WebSocket protocol violation: multiple Sec-WebSocket-Key headers`.
   - Key empty or absent: 400 `WebSocket protocol violation: missing Sec-WebSocket-Key`.
   - Key not standard base64 of exactly 16 bytes (22 alphabet characters and
     `==`; the unused bits of the last character may be non-zero): 400
     `WebSocket protocol violation: invalid Sec-WebSocket-Key "<k>", must be a 16 byte base64 encoded string`,
     the key written as Go's `%q` does.

Consequences that clients and tests can see: a malformed key or version costs
a rate token (ten of them in a burst end in 429, which the old Rust answered
with 400 for ever), and with the slots exhausted a malformed handshake is 503,
not 400. A foreign Origin is 403 whatever else is wrong with the request.

## Results

| Run | Rust binary | Cases identical |
|---|---|---|
| Before (relay.rs as committed in `d10d0d1e`) | version and key checked first, key only by length 24 | 26 of 60 (the 2 repeated-empty-key cases did not exist yet) |
| After | checks in Go's order, key as above | **62 of 62** |

What differed before (all now identical):

- A key of the right length but not 16 bytes of base64 (`!!!…==`, 18 bytes in
  24 characters, url-safe alphabet, padding in the middle, a space inside) was
  accepted with 101, or refused with the wrong text (`not a WebSocket handshake`).
- Short, long, non-ASCII, quote and backslash keys had the wrong message (Go
  quotes the key with `%q`).
- A repeated key header was accepted when the first was good, and refused with
  the wrong message otherwise.
- Bad version with a foreign Origin: 400 instead of 403 (the same for a bad key
  and for both).
- Ten malformed keys never ran down the rate; the eleventh was 400, not 429; a
  good handshake after the burst was 101, not 429.

## Where it is tested

- `scripts/rust-port/ws-handshake-parity.sh` (needs the Go binary; the
  differential above).
- `core/neo-server/tests/relay.rs`: `malformed_keys_are_refused_with_the_go_messages`,
  `several_faults_at_once_are_answered_in_gos_order`,
  `a_refused_key_spends_a_rate_token_and_gives_its_slot_back` (offline, same
  cases, plus the cap: a malformed key is 503 with the only slot held, and the
  slot is free again afterwards).
- Unit tests in `relay.rs` for the base64 rule, `%q` quoting and the
  version/key order.

## Not compared

- The unauthenticated cap against the Go binary (100 sessions held open would
  be a load run); it is covered offline with a cap of 1.
- `%q` for characters Go calls non-printable but Rust's `char::is_control`
  does not (for example U+00AD, U+2028): the message would differ. The HTTP
  parser rejects bytes that are not UTF-8 before this point.

## Other evidence kept

`web-parity.sh` (HTTP and relay-path cases): 86 of 86 identical with the new
binary, as before. `cargo test -p neo-server`: lib 97, parity 9, quic 15,
quic_bin 2, relay 18, relay_bin 3, restart 3, session 28, store 12, all passing.
