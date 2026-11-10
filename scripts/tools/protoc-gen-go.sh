#!/usr/bin/env bash
# Print the path of a protoc-gen-go v1.36.11, the version the committed Go
# code was generated with.
#
# One on PATH that reports that version is used as it is (CI installs it with
# `go install`). Otherwise it is built with `go install` into .tools/bin at the
# repository root, and later runs reuse it. Progress goes to stderr; stdout is
# only the path.
set -euo pipefail

VERSION=v1.36.11

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bin="$root/.tools/bin/protoc-gen-go"
want="protoc-gen-go $VERSION"

if command -v protoc-gen-go >/dev/null 2>&1 && [ "$(protoc-gen-go --version 2>/dev/null)" = "$want" ]; then
	command -v protoc-gen-go
	exit 0
fi
if [ -x "$bin" ] && [ "$("$bin" --version 2>/dev/null)" = "$want" ]; then
	echo "$bin"
	exit 0
fi
command -v "${GO:-go}" >/dev/null 2>&1 || { echo "protoc-gen-go.sh: no go on PATH to build protoc-gen-go $VERSION" >&2; exit 1; }
echo "protoc-gen-go.sh: go install google.golang.org/protobuf/cmd/protoc-gen-go@$VERSION into .tools/bin" >&2
mkdir -p "$root/.tools/bin"
GOBIN="$root/.tools/bin" GOFLAGS=-mod=mod "${GO:-go}" install "google.golang.org/protobuf/cmd/protoc-gen-go@$VERSION" >&2
echo "$bin"
