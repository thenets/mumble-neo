#!/usr/bin/env bash
# A real browser and core/neo-client exchange cameras through the server named
# by NEO_SERVER_BIN (default: the Go server; SERVER_IMPL=rust for the Rust one).
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-client --example camera_peer

export NEO_CAMERA_PEER="$CARGO_TARGET_DIR/debug/examples/camera_peer"
export E2E_HOST=127.0.0.1
export E2E_TARGET="$repo/core/interop/web/camera.mjs"
exec "$repo/web/integration/run.sh"
