#!/usr/bin/env bash
# A real browser and core/neo-client on one server, after the join.
# SERVER_IMPL=rust (or NEO_SERVER_BIN) picks the server, as for web/integration/run.sh.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-client --example post_join_peer

export NEO_POST_JOIN_PEER="$CARGO_TARGET_DIR/debug/examples/post_join_peer"
openssl dgst -sha256 "$NEO_POST_JOIN_PEER"
export E2E_HOST=127.0.0.1
export E2E_TARGET="$repo/core/interop/web/post-join.mjs"
exec "$repo/web/integration/run.sh"
