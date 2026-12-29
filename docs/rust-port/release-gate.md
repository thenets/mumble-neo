# Rust production release gate

Record the full candidate commit, version, selected server and client executable paths and hashes, and the image IDs or digests. Keep the logs and the results for each platform. A successful build satisfies the build check. The matching executable or package must pass its runtime checks separately.

## Server and clients

- Require `CI` for the candidate, including the production Rust image smoke on Linux amd64 and arm64, the protobuf and locked notices checks, and the browser suites on the built Rust server. Run the hosted video suites on a runner that can sustain the frame-rate checks, or record the matching local gate results.
- Require `rust-core` and the Rust client admission, post-join, and encrypted voice cases against both server implementations. The comparators use the Go server reference and its protocol clients. Require the same screen-share rejection assertions for both executables, classic voice and admission, and Rust media and existing-database coverage. Retain the Go reference and historical test sources in Git.
- The shutdown probe checks the `UserRemoved` event that lets a Neo client play a classic member's departure sound. In five local Go runs the event arrived before full shutdown in two WebTransport sessions and three relay sessions. In five Rust runs it arrived in zero sessions on either transport. Both servers delivered an ordinary classic disconnect in every run on both transports. The gate requires the Rust behavior during full shutdown so clients see a shutdown and can recover a share after restart. It requires the ordinary departure event and records the Go race without requiring either outcome on a full Go shutdown. The probe observes the control messages and doesn't record speaker output. Run `scripts/rust-port/server-parity-gate.sh` through Bash. [Supporting test](../../server/internal/mumble/classictest/shutdown_test.go)
- Keep the original camera reconnect failure open for investigation. The isolated timing evidence reported eight passes on each server, and the test was unchanged. Require the hosted web type check, including the updated audience test and fixture.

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
