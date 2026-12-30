#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=core/scripts/common.sh
source "$(dirname "$0")/common.sh"
cd "$core_dir"
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --locked --workspace
# Only the watch slices use the host-backed discovery and relay callbacks.
cargo clippy --locked -p neo-ffi --no-default-features --all-targets -- -D warnings
cargo test --locked -p neo-ffi --no-default-features
scripts/check-rust-licenses.sh
interop/check-signatures.sh
neo-ffi/scripts/abi-check.sh
