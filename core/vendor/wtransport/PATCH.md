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

A third patch, in `src/driver/streams/settings.rs`, sends the WebTransport
SETTINGS of the current drafts that webtransport-go's server sends and that
`wtransport_proto`'s `SettingsBuilder` cannot write: `SETTINGS_WT_ENABLED`
(0x2c7cf000), `SETTINGS_WT_MAX_SESSIONS` (0x14e9cd29) and the three
`SETTINGS_WT_INITIAL_*` limits, after upstream's own settings (draft-06
`ENABLE_WEBTRANSPORT` included). Without `SETTINGS_WT_ENABLED`
webtransport-go's client (`neoclient`, the Go integration suite) refuses the
server with "server didn't enable WebTransport"; Safari wants
`SETTINGS_WT_MAX_SESSIONS`. With it, `src/driver/mod.rs` takes a CONNECT
whose `:protocol` is draft 15's `webtransport-h3` (what webtransport-go's
client sends) as the older `webtransport` that `wtransport_proto` checks
for, as webtransport-go's server takes both.

`Connection::close_session` (`src/connection.rs`, `Driver::close_session`
in `src/driver/mod.rs`, `close_capsule` and `run` in
`src/driver/streams/connect.rs`) closes a session as webtransport-go's
`CloseWithError` does: a CLOSE_WEBTRANSPORT_SESSION capsule with the code
and reason on the CONNECT stream and its FIN; the QUIC connection closes
once the peer ended its side, or after `CLOSE_LINGER` (3 s). Upstream's
`close` closes the QUIC connection with the code instead, which a browser
or webtransport-go reports as a connection error, not as the session's
close code and reason. The server uses `close_session`
(`neo-server/src/quic.rs`). `Connection::closed` now reports a session
ended by such a capsule (either side's) as `ApplicationClosed` with its code
and reason, instead of the QUIC close that follows it. The settings test is
`cargo test --manifest-path core/vendor/wtransport/Cargo.toml --no-default-features --features ring --lib driver::streams::settings::tests`.
