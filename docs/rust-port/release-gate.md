# Rust production release gate

Record the full candidate commit, version, selected server and client executable paths and hashes, and the image IDs or digests. Keep the logs and the results for each platform. A successful build satisfies the build check. The matching executable or package must pass its runtime checks separately.

## Server and clients

- Require `CI` for the candidate, including the production Rust image smoke on Linux amd64 and arm64, the protobuf and locked notices checks, and the browser suites on the built Rust server. Run the hosted video suites on a runner that can sustain the frame-rate checks, or record the matching local gate results.
- Require `rust-core` and the Rust client admission, post-join, and encrypted voice cases against both server implementations. The comparators use the Go server reference and its protocol clients. Require the same screen-share rejection assertions for both executables, classic voice and admission, and Rust media and existing-database coverage. Retain the Go reference and historical test sources in Git.
- Run `scripts/rust-port/server-parity-gate.sh` through Bash. The shutdown probe requires the classic departure event during an ordinary disconnect and a remote shutdown code 205 on WebTransport and relay during a signalled shutdown. The probe sends SIGINT; SIGTERM, what `docker stop` sends, takes the same shutdown path and is covered by the Rust `at_sigterm` tests, not by this probe. During shutdown the Go reference can send the classic departure first. Rust must suppress it so viewers keep following the sharer after restart. In five local runs per binary, Go sent the departure first in one WebTransport session and four relay sessions. Rust sent it in zero sessions on either transport. Both binaries met the ordinary disconnect and shutdown code requirements in every run. The probe checks control messages. [Supporting test](../../server/internal/mumble/classictest/shutdown_test.go)
- Run the native camera reconnect test with `NEO_TEST_SERVER` set to each binary. It checks that a relay publisher reconnects with the original camera configuration and a fresh share, and that a QUIC viewer receives the fixture keyframe before and after reconnect. The original failure did not recur in eight runs per binary, and the expanded test also passed eight runs per binary. Require the hosted web type check, including the updated audience test and fixture.

## Native apps and packages

Run `rust-core`, `android`, `desktop-tauri` and `native-release` CI for the candidate. The earlier native evidence used earlier artifacts. Verify these remaining checks on the release candidate and retain each result.

| Platform | Required before release |
| --- | --- |
| macOS | Before a branch update, pass the full local runtime suite with the Rust app and server in the same guest and SQLite on guest-local storage. Mount and verify the final universal DMG, check signatures and notarization, and exercise the installed app against Rust. |
| iOS | Build the simulator app in CI and run app and peer tests. Repeat runtime tests against the candidate Rust server, including encrypted audio over QUIC and relay, restart, identity and cameras. Verify signed physical-device builds if distributed. |
| watchOS | Build and test the paired apps in CI. Repeat paired simulator runtime tests for configuration handoff, authenticated voice, push to talk and restart. Verify signed device builds if distributed. |
| Android | Pass host-compatible SDK and NDK checks, JVM tests, lint and APK builds. Run two-emulator interoperability against Rust, then verify the signed release APK and upgrade path. |
| Linux | Build x86_64 and arm64 AppImages and Flatpaks with staged Rust libraries. Exercise the GUI, voice and package runtime in the Linux lane. Verify the final artifacts and the AppImage source archives. |
| Windows | Build x64 and arm64 release ZIPs with staged Rust libraries. Exercise the GUI, voice, and package runtime on Windows. Verify downloads and architecture-specific contents. |
| Tauri | Pass the hosted wrapper tests and builds. Run the actual WebView client against Rust and smoke-test the packaged targets that will ship. |

Require review and owner approval before merging. Get separate owner approval before publishing the image, tag, download feeds or release. After publication, verify the signed feed and downloaded artifacts and pull the published image by digest to repeat its smoke test.
