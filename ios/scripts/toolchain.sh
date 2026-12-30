#!/usr/bin/env bash
# Whether this host can build and test the iPhone app (make ios, ios-test,
# ios-e2e): a Mac with Xcode (and its iOS platform: an iOS simulator
# runtime), Rust (libneo, core/) and xcodegen (ios/project.yml). Exit 0 when it can;
# otherwise print what is missing on one line and exit 1. scripts/gate.sh
# uses it to skip the ios-unit and ios-e2e suites with that line instead of
# failing on a host without the toolchain (Linux CI, a Mac without Xcode's
# iOS platform).
set -uo pipefail

[ "$(uname -s)" = Darwin ] || { echo "not macOS ($(uname -s)): the iPhone app builds only on a Mac"; exit 1; }
command -v xcodebuild >/dev/null 2>&1 && xcodebuild -version >/dev/null 2>&1 ||
	{ echo "no Xcode (xcodebuild fails; install Xcode and run xcode-select -s /Applications/Xcode.app)"; exit 1; }
command -v swift >/dev/null 2>&1 || { echo "no swift on PATH (Xcode's toolchain)"; exit 1; }
PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
command -v cargo >/dev/null 2>&1 || { echo "no cargo (libneo is the Rust core in core/; install Rust, see core/scripts/README.md)"; exit 1; }
command -v "${XCODEGEN:-xcodegen}" >/dev/null 2>&1 || { echo "no xcodegen on PATH (brew install xcodegen)"; exit 1; }
xcrun simctl list runtimes available 2>/dev/null | grep -q '^iOS ' ||
	{ echo "no iOS simulator runtime (xcodebuild -downloadPlatform iOS)"; exit 1; }
exit 0
