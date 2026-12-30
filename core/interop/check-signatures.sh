#!/usr/bin/env bash
# Compare cbindgen's declarations of neo-ffi with the checked-in C header,
# core/neo-ffi/include/libneo.h, the contract the native apps build against.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/lib/safe-rm.sh
source "$repo/scripts/lib/safe-rm.sh"
tmp="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$tmp"' EXIT

"${CBINDGEN:-cbindgen}" --quiet --config "$repo/core/neo-ffi/cbindgen.toml" \
    --crate neo-ffi "$repo/core" --output "$tmp/rust-libneo.h"
python3 "$repo/core/interop/check-signatures.py" "${CLANG:-clang}" \
    "$repo/core/neo-ffi/include/libneo.h" "$tmp/rust-libneo.h"
