# Rust libneo build checks

Run these scripts from the repository root. They use the locked `core/` workspace, expect the `neo-ffi` library target to be named `neo`, and ship the C header and module map in `core/neo-ffi/include/` (see `docs/libneo.md`). Every native app builds libneo this way; no build reads the Go reference library in `server/cmd/libneo`.

## Apple XCFramework

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin aarch64-apple-ios aarch64-apple-ios-sim
rustup toolchain install "${WATCH_TOOLCHAIN:-nightly-2026-12-15}" --profile minimal --component rust-src
UNIVERSAL=1 IOS=1 WATCH=1 macos/scripts/libneo-rs.sh
```

Use Xcode with the macOS, iOS, and watchOS SDKs. The output is `macos/build/libneo-rs/LibNeo.xcframework`, with `core/neo-ffi/include/libneo.h` and `module.modulemap` as its headers. Without flags it holds arm64 macOS; `UNIVERSAL=1` adds x86_64 macOS (`make macos-dist`), `IOS=1` the arm64 iOS device and simulator (`make ios-libneo`), and `WATCH=1` arm64 plus arm64_32 watchOS device and arm64 watchOS simulator libraries (`make watch-project`). The watchOS slices build the standard library from source and disable `neo-ffi` default features. Deployment target defaults are macOS 15.0, iOS 18.0, and watchOS 11.0. Override them with `MACOSX_DEPLOYMENT_TARGET`, `IPHONEOS_DEPLOYMENT_TARGET`, and `WATCHOS_DEPLOYMENT_TARGET`.

## .NET native libraries

```bash
dotnet/scripts/libneo-rs.sh host
dotnet/scripts/libneo-rs.sh osx-arm64 osx-x64
rustup target add aarch64-unknown-linux-gnu x86_64-unknown-linux-gnu
dotnet/scripts/libneo-rs.sh linux-arm64 linux-x64
```

Omit the RID to select the host. Explicit RIDs are `osx-arm64`, `osx-x64`, `linux-arm64`, `linux-x64`, `win-arm64`, and `win-x64`. Install the corresponding Rust targets and native linker tools before building. Same-architecture builds on Linux use the native compiler and linker. Cross-builds for Linux use Zig with glibc 2.34 by default, matching `dotnet/scripts/native.sh`. Set `ZIG` to override the executable or `GLIBC` to select a different glibc version. Windows uses MSVC targets and requires Visual Studio C++ build tools with the Windows SDK.

For local Windows VM tests from macOS, use the optional GNU/LLVM cross-build with Zig. The CI builds on Windows continue to use MSVC. Start the test VM before running the end-to-end suite.

```bash
rustup target add aarch64-pc-windows-gnullvm x86_64-pc-windows-gnullvm
NEO_WINDOWS_ZIG=1 dotnet/scripts/libneo-rs.sh win-arm64 win-x64
WINDOWS_GATE=1 make windows-e2e
```

Some Zig linkers lack the Cortex-A53 erratum 843419 workaround. The ARM64 cross-build reports when it skips that linker option. Same-architecture Linux builds pass through Rust's linker options.

Each RID gets `dotnet/native/libneo-rs/<rid>/` with the library name expected by the C# loader and `include/libneo.h`. To exercise it in a client, point `NEO_NATIVE_DIR` to a directory with the Rust library and the client's other native dependencies, including Opus and VPX.

## Android compile checks

```bash
rustup target add aarch64-linux-android x86_64-linux-android
ANDROID_NDK_HOME=/path/to/ndk core/scripts/check-android.sh
```

The check uses the NDK's C tools for dependencies and runs `cargo check` on neo-ffi and the Android JNI adapter for arm64 and x64 at API 29 by default. Set `ANDROID_API` to select a different API level.

## License inventory

```bash
mkdir -p licenses/core
core/scripts/rust-licenses.py > /tmp/neo-rust-licenses.tsv
cp /tmp/neo-rust-licenses.tsv licenses/core/CRATES-LICENSES.tsv
core/scripts/check-rust-licenses.sh
```

Review the generated TSV before updating the baseline. The scripts use Python 3 and `cargo metadata --locked --all-features` to inventory the workspace's resolved dependencies, including build, dev, and target-specific crates. License expressions and file references come from crate manifests. Empty fields indicate missing metadata. The report tracks license declarations for review. Shipping notices, upstream license texts, and Rust toolchain notices need their own review.

These scripts cover compilation and artifact assembly. Client integration, ABI coverage, protocol parity, and runtime behavior require separate verification.
