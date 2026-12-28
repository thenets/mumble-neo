#!/usr/bin/env bash
# Self-test: a test build of the neo-server crate with empty web assets
# (NEO_WEB_DIST pointing at an empty scratch directory) in a scratch Cargo
# target directory (CARGO_TARGET_DIR) must leave the usual outputs alone:
#
#   core/target/release/mumble-neo   (mtime, size and checksum unchanged)
#   server/web/dist                  (every file's size and mtime unchanged)
#
# It also checks that the scratch binary was built, where server-bin.sh says,
# and that nothing of the real web build was embedded in it. Needs cargo; the
# build is the neo-server crate only (no client libraries, no other builds).
#
#   scripts/rust-port/isolated-build.test.sh
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PATH="$HOME/.cargo/bin:$PATH"
. "$root/scripts/lib/safe-rm.sh"
tmp="$(safe_mktemp_dir)" || exit 2
trap 'safe_rm_tmp "$tmp"' EXIT

target="$tmp/target"
emptydist="$tmp/empty-dist"
mkdir -p "$emptydist"
real_bin="$root/core/target/release/mumble-neo"
real_dist="$root/server/web/dist"

fingerprint() { # a stable description of the production outputs
	if [ -e "$real_bin" ]; then
		ls -l -T "$real_bin"
		shasum -a 256 "$real_bin"
	else
		echo "$real_bin absent"
	fi
	if [ -d "$real_dist" ]; then
		(cd "$real_dist" && find . -type f -exec ls -l -T {} + | sort -k9)
	else
		echo "$real_dist absent"
	fi
}

fails=0
check() { if [ "$2" = ok ]; then echo "PASS  $1"; else echo "FAIL  $1: $2"; fails=$((fails + 1)); fi; }

before="$(fingerprint)"

log="$tmp/build.log"
if (cd "$root/core" && env -u NEO_SERVER_BIN CARGO_TARGET_DIR="$target" NEO_WEB_DIST="$emptydist" \
	cargo build --release -p neo-server >"$log" 2>&1); then
	check "isolated build succeeds" ok
else
	check "isolated build succeeds" "cargo failed, see tail: $(tail -n 5 "$log" | tr '\n' ' ')"
fi

# The binary is where server-bin.sh looks for it, with this target directory.
got="$(env -u NEO_SERVER_BIN CARGO_TARGET_DIR="$target" SERVER_IMPL=rust "$root/scripts/rust-port/server-bin.sh" 2>&1)"
[ "$got" = "$target/release/mumble-neo" ] && [ -x "$got" ] && check "scratch binary found by server-bin.sh" ok ||
	check "scratch binary found by server-bin.sh" "printed '$got'"

# Empty web assets: nothing is embedded. A control build with a fixture
# index.html (same scratch target) must embed its marker, so the check can fail.
marker="isolated-build-test-marker-7f3a9c"
if grep -aqF "$marker" "$target/release/mumble-neo"; then
	check "empty-assets binary embeds no web files" "marker found"
else
	check "empty-assets binary embeds no web files" ok
fi
fixture="$tmp/fixture-dist"
mkdir -p "$fixture"
printf '<!doctype html><title>%s</title>\n' "$marker" >"$fixture/index.html"
if (cd "$root/core" && env -u NEO_SERVER_BIN CARGO_TARGET_DIR="$target" NEO_WEB_DIST="$fixture" \
	cargo build --release -p neo-server >"$log" 2>&1) && grep -aqF "$marker" "$target/release/mumble-neo"; then
	check "control build with a fixture dist embeds it" ok
else
	check "control build with a fixture dist embeds it" "marker not embedded or build failed"
fi

[ "$(fingerprint)" = "$before" ] && check "core/target/release/mumble-neo and server/web/dist unchanged" ok ||
	check "core/target/release/mumble-neo and server/web/dist unchanged" "changed"

[ "$fails" -eq 0 ] || { echo "isolated-build.test: $fails failed"; exit 1; }
echo "isolated-build.test: all passed"
