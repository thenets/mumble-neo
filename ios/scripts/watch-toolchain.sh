#!/usr/bin/env bash
set -euo pipefail
ios/scripts/toolchain.sh
export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
xcrun simctl list runtimes available | grep -q '^watchOS ' ||
    { echo 'no watchOS simulator runtime'; exit 1; }
pinned=$(awk -F'"' '/^channel =/ {print $2}' core/watch/rust-toolchain.toml)
toolchain="${WATCH_TOOLCHAIN:-$pinned}"
command -v rustup >/dev/null && rustup component list --toolchain "$toolchain" --installed 2>/dev/null | grep -q '^rust-src' ||
    { echo "Rust $toolchain with rust-src required for the watch client"; exit 1; }
