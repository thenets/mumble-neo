#!/usr/bin/env bash
# Which server binary a harness starts: the one place that decides, so a test
# can never run the Go server while claiming to test another one.
#
#   scripts/rust-port/server-bin.sh            print the absolute path
#   scripts/rust-port/server-bin.sh --build    build the chosen implementation
#                                              first (not with NEO_SERVER_BIN)
#
# The choice, in order:
#   NEO_SERVER_BIN=<path>   exactly that file. It must exist and be
#                           executable, else this fails (exit 1), never falls
#                           back to another binary.
#   SERVER_IMPL=rust        core/target/release/mumble-neo (the neo-server crate),
#                           or $CARGO_TARGET_DIR/release/mumble-neo when that is set
#   SERVER_IMPL=go, or nothing set (the default)   server/bin/mumble-neo
#
# NEO_SERVER_BIN together with SERVER_IMPL is allowed only when they name the
# same file. The old names SERVER_BIN and MUMBLE_NEO_BIN are an error (exit 1)
# so a stale setting is not silently ignored.
#
# Exit codes: 0 printed a path; 1 the choice is wrong (bad path, conflict,
# retired variable); 2 the default binary is not built yet (callers print
# SKIP, as they always did).
#
# `--build` for rust compiles with the version and commit of the Go binary
# (read from `server/bin/mumble-neo -version`), so both print the same.
# `--build` for go is `make server`.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PATH="$HOME/.cargo/bin:$PATH"
go_bin="$root/server/bin/mumble-neo"
# CARGO_TARGET_DIR (which cargo honours too) moves the Rust build: a test builds
# and runs a throwaway binary there and never touches core/target/release.
rust_bin="${CARGO_TARGET_DIR:-$root/core/target}/release/mumble-neo"

die() { echo "server-bin: $*" >&2; exit 1; }

for old in SERVER_BIN MUMBLE_NEO_BIN; do
	[ -z "${!old:-}" ] || die "$old is retired: use NEO_SERVER_BIN=<path to the server binary>"
done

impl="${SERVER_IMPL:-go}"
case "$impl" in go) impl_bin="$go_bin" ;; rust) impl_bin="$rust_bin" ;; *) die "SERVER_IMPL must be go or rust, not '$impl'" ;; esac

abs() { printf '%s/%s\n' "$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" "$(basename "$1")"; }

if [ -n "${NEO_SERVER_BIN:-}" ]; then
	bin="$(abs "$NEO_SERVER_BIN")"
	if [ -n "${SERVER_IMPL:-}" ] && [ "$bin" != "$(abs "$impl_bin")" ]; then
		die "NEO_SERVER_BIN=$NEO_SERVER_BIN and SERVER_IMPL=$SERVER_IMPL name different binaries; set one"
	fi
	{ [ -f "$bin" ] && [ -x "$bin" ]; } || die "NEO_SERVER_BIN=$NEO_SERVER_BIN is not an executable file"
	printf '%s\n' "$bin"
	exit 0
fi

bin="$impl_bin"
if [ "${1:-}" = "--build" ]; then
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
if ! { [ -f "$bin" ] && [ -x "$bin" ]; }; then
	echo "server-bin: $bin does not exist; build it: scripts/rust-port/server-bin.sh --build (SERVER_IMPL=$impl)" >&2
	exit 2
fi
printf '%s\n' "$bin"
