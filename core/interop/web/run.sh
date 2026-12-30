#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-client --example web_peer

export NEO_WEB_PEER="$CARGO_TARGET_DIR/debug/examples/web_peer"
openssl dgst -sha256 "$NEO_WEB_PEER"
export E2E_HOST=127.0.0.1
export E2E_TARGET="$repo/core/interop/web/interop.mjs"
exec "$repo/web/integration/run.sh"
