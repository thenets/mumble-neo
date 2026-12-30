#!/usr/bin/env bash
# A real browser and core/neo-client exchange encrypted voice, mute and
# permission checks, and screen shares with audio (both ways at once, then
# through server restarts), over both transport pairings, against the server
# named by NEO_SERVER_BIN (default: the Go server; SERVER_IMPL=rust for the
# Rust one). It starts and stops its own server (web/integration/run.sh).
#
# MEDIA_RESTARTS=N sets how many server restarts the recovery step does
# (default 3).
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-client --example media_peer

export NEO_MEDIA_PEER="$CARGO_TARGET_DIR/debug/examples/media_peer"
export E2E_HOST=127.0.0.1
export E2E_TARGET="$repo/core/interop/web/media.mjs"
exec "$repo/web/integration/run.sh"
