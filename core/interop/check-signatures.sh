#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

"${CBINDGEN:-cbindgen}" --quiet --config "$repo/core/neo-ffi/cbindgen.toml" \
    --crate neo-ffi "$repo/core" --output "$tmp/rust-libneo.h"
python3 "$repo/core/interop/check-signatures.py" "${CLANG:-clang}" \
    "$repo/server/cmd/libneo/libneo.h" "$tmp/rust-libneo.h"
