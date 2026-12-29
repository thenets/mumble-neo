#!/usr/bin/env bash
# Admission, a full server and replacement, with a browser and core/neo-client.
# SERVER_IMPL=rust (or NEO_SERVER_BIN) picks the server, as for
# web/integration/run.sh; run it once per implementation to compare them.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-client --example post_join_peer

export NEO_POST_JOIN_PEER="$CARGO_TARGET_DIR/debug/examples/post_join_peer"
openssl dgst -sha256 "$NEO_POST_JOIN_PEER"
export E2E_HOST=127.0.0.1
export E2E_SERVER_ARGS="-max-users 4"
export E2E_TARGET="$repo/core/interop/web/admission.mjs"
exec "$repo/web/integration/run.sh"
