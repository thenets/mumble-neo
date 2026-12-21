#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out=android/app/build/generated/neoProto
mkdir -p "$out"
"$(scripts/tools/protoc.sh)" -I proto --java_out=lite:"$out" proto/neo/v1/neo.proto proto/libneo/v1/libneo.proto
