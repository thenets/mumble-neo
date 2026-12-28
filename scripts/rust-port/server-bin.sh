#!/usr/bin/env bash
# Which server binary a harness should start: the one place that knows.
#
#   scripts/rust-port/server-bin.sh            print the path
#   scripts/rust-port/server-bin.sh --build    build that implementation first
#
# Selection, first match wins:
#   SERVER_BIN=<path>      that file, whatever it is
#   SERVER_IMPL=rust       core/target/release/mumble-neo (the neo-server crate)
#   SERVER_IMPL=go, or unset (the default)   server/bin/mumble-neo (make server)
#
# The default never changes with the environment of a machine: without
# SERVER_BIN or SERVER_IMPL the answer is the Go binary, as before.
#
# `--build` for rust compiles with the version and commit of the Go binary
# (read from `server/bin/mumble-neo -version`), so both print the same.
# `--build` for go is `make server`.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PATH="$HOME/.cargo/bin:$PATH"
go_bin="$root/server/bin/mumble-neo"
rust_bin="$root/core/target/release/mumble-neo"

impl="${SERVER_IMPL:-go}"
case "$impl" in go | rust) ;; *) echo "server-bin: SERVER_IMPL must be go or rust, not '$impl'" >&2; exit 2 ;; esac

if [ -n "${SERVER_BIN:-}" ]; then
	bin="$SERVER_BIN"
elif [ "$impl" = rust ]; then
	bin="$rust_bin"
else
	bin="$go_bin"
fi

if [ "${1:-}" = "--build" ] && [ -z "${SERVER_BIN:-}" ]; then
	if [ "$impl" = go ]; then
		make -C "$root" server >&2
	else
		version="dev"; commit="unknown"
		if [ -x "$go_bin" ]; then
			line="$("$go_bin" -version)"        # mumble-neo <version> (<commit>)
			version="$(printf '%s' "$line" | awk '{print $2}')"
			commit="$(printf '%s' "$line" | sed -e 's/.*(//' -e 's/)$//')"
		fi
		MUMBLE_NEO_VERSION="$version" MUMBLE_NEO_COMMIT="$commit" \
			cargo build --release --manifest-path "$root/core/Cargo.toml" -p neo-server >&2
	fi
fi
printf '%s\n' "$bin"
