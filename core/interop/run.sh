#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/core/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
"${CARGO:-cargo}" build --locked --manifest-path "$repo/core/Cargo.toml" -p neo-ffi

cd "$repo/server"
CGO_ENABLED=1 go build -buildmode=c-archive -o "$tmp/go-libneo.a" ./cmd/libneo
python3 - "$repo" "$tmp/overlay.json" <<'PY'
import json
import pathlib
import sys
repo, overlay = map(pathlib.Path, sys.argv[1:])
virtual = repo / "server/cmd/libneo/interop_overlay_test.go"
source = repo / "core/interop/abi_test.go"
overlay.write_text(json.dumps({"Replace": {str(virtual): str(source)}}))
PY
NEO_INTEROP_GO="$tmp/go-libneo.a" NEO_INTEROP_RUST="$CARGO_TARGET_DIR/debug/libneo.a" \
    CGO_ENABLED=1 go test -overlay "$tmp/overlay.json" -run '^TestLibneo(Interop|MixedPeers)$' -count=1 -v ./cmd/libneo
