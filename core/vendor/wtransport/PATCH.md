# Local wtransport 0.7.2 patch

This directory contains the `wtransport` 0.7.2 crates.io release. The release
archive has SHA-256 `b4273ce3157a3262a68665f8d3f20a0ac0c5b8a69ffd67f05ae986832ebec036`.
The license texts are from the release's upstream commit
[`d022a6ad5f6260cb526e06d8ca42d09516ce6440`](https://github.com/BiagioFesta/wtransport/tree/d022a6ad5f6260cb526e06d8ca42d09516ce6440).

The patch changes `src/driver/streams/connect.rs` to parse capsules across
HTTP/3 DATA frames as specified by [RFC 9297](https://www.rfc-editor.org/rfc/rfc9297#section-3.1).
It changes `src/driver/mod.rs` to keep CONNECT frame reads alive when other driver
events arrive. `core/interop/live.sh` verifies that a client receives the Go
server's close code and reason. The focused parser tests run with
`cargo test --manifest-path core/vendor/wtransport/Cargo.toml --no-default-features --features ring --lib driver::streams::connect::tests`.

A second patch serves plain HTTP/3 as the Go server does (its `serveHTTP`):

- `src/http.rs` (new) defines `HttpRequest`, `HttpResponse` and the
  `HttpHandler` trait; `Endpoint::set_http_handler` installs one. When one is
  set, `src/driver/mod.rs` hands a request stream whose `:method` is not
  `CONNECT` to `src/driver/plain.rs` (new), which answers it with the
  handler (HEADERS, then DATA frames of at most 16 KiB) instead of treating
  it as a session request. `src/driver/streams/mod.rs` gains `write_frame`
  and `finish` on the remote bidirectional H3 stream for that.
- `SessionRequest::respond` (`src/endpoint.rs`) refuses a CONNECT with any
  status, header fields and a body (Go answers 503 "server busy" and the
  like with a text body; upstream only has 403, 404 and 429 without one).
- A refused session request (`respond` and the upstream refusals) keeps its
  QUIC connection open until the client closes it or `REFUSED_LINGER`
  (10 s) passes: dropping the last handle closed it at once, and a client
  could lose the acknowledged but unread answer to the close.

The tests are `core/neo-server/tests/h3.rs`.
