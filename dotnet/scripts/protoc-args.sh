#!/usr/bin/env bash
# protoc without a response file, for Neo.Proto on linux-arm64.
#
# Grpc.Tools hands protoc its arguments in a response file (@file, one per
# line), and the linux_arm64 protoc it ships (2.76.0: libprotoc 31.1)
# segfaults reading one (exit 139; the same arguments on the command line
# work). Neo.Proto.csproj points Protobuf_ProtocFullPath here on Linux
# arm64 and writes the packaged protoc's path to obj/protoc-path in the
# project directory, which is the working directory protoc runs in. This
# expands every @file into its lines and runs that protoc.
set -euo pipefail
real="$(cat obj/protoc-path)"
args=()
for a in "$@"; do
	if [ "${a#@}" != "$a" ]; then
		while IFS= read -r line || [ -n "$line" ]; do
			[ -n "$line" ] && args+=("$line")
		done < "${a#@}"
	else
		args+=("$a")
	fi
done
exec "$real" "${args[@]}"
