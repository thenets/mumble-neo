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
