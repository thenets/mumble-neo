#!/usr/bin/env bash
# Whether this host can build and test the native macOS app (make macos,
# macos-test, proto-swift-check). Exit 0 when it can; otherwise print what is
# missing on one line and exit 1. scripts/gate.sh uses it to skip the
# macos-unit suite with that line instead of failing on a host without the
# toolchain (Linux CI, a Mac without Xcode).
#
# Unlike desktop-tauri, the host tests raise no prompts: they touch neither
# the microphone nor the Keychain (those tests need NEO_DEVICE_TESTS=1), so
# they run on any Mac with the toolchain.
set -uo pipefail

[ "$(uname -s)" = Darwin ] || { echo "not macOS ($(uname -s)): the native app builds only on a Mac"; exit 1; }
command -v xcodebuild >/dev/null 2>&1 && xcodebuild -version >/dev/null 2>&1 ||
	{ echo "no Xcode (xcodebuild fails; install Xcode and run xcode-select -s /Applications/Xcode.app)"; exit 1; }
command -v swift >/dev/null 2>&1 || { echo "no swift on PATH (Xcode's toolchain)"; exit 1; }
PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
command -v cargo >/dev/null 2>&1 || { echo "no cargo (libneo is the Rust core in core/; install Rust, see core/scripts/README.md)"; exit 1; }
exit 0
