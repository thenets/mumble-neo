#!/usr/bin/env bash
# Self-test of scripts/rust-port/server-bin.sh and web-parity.sh with a
# placeholder in place of the Rust release binary. Everything happens under a
# scratch directory: the placeholder, the cargo target directory and the
# parity run's temporary files. The production outputs (core/target/release,
# server/bin) are only read, to prove they are unchanged at the end.
#
#   scripts/rust-port/server-bin.test.sh
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
tmp="$(safe_mktemp_dir)" || exit 2
trap 'safe_rm_tmp "$tmp"' EXIT
here="$root/scripts/rust-port"

# A placeholder: an executable that is not a server.
target="$tmp/target"
mkdir -p "$target/release"
printf '#!/bin/sh\nexit 0\n' >"$target/release/mumble-neo"
chmod +x "$target/release/mumble-neo"

fingerprint() { # mtime and size of the production binaries, if present
	for f in "$root/core/target/release/mumble-neo" "$root/server/bin/mumble-neo"; do
		[ -e "$f" ] && stat -f '%N %m %z' "$f" 2>/dev/null || stat -c '%n %Y %s' "$f" 2>/dev/null || echo "$f absent"
	done
}
before="$(fingerprint)"

fails=0
check() { if [ "$2" = ok ]; then echo "PASS  $1"; else echo "FAIL  $1: $2"; fails=$((fails + 1)); fi; }

# 1. CARGO_TARGET_DIR moves the Rust binary: the script must name the file in
#    that directory, not core/target/release (which a test must not build into
#    or run from).
got="$(env -u NEO_SERVER_BIN CARGO_TARGET_DIR="$target" SERVER_IMPL=rust "$here/server-bin.sh" 2>&1)"
[ "$got" = "$target/release/mumble-neo" ] && check "server-bin follows CARGO_TARGET_DIR" ok ||
	check "server-bin follows CARGO_TARGET_DIR" "printed '$got', wanted '$target/release/mumble-neo'"

# 2. web-parity with the placeholder as the candidate fails (exit 1 or 2), and
#    never reports success.
out="$(env -u NEO_SERVER_BIN PARITY_CAND_BIN="$target/release/mumble-neo" "$here/web-parity.sh" 2>&1)"
rc=$?
{ [ "$rc" -ne 0 ] && ! printf '%s' "$out" | grep -q '^web-parity: [0-9]* passed, 0 differ'; } &&
	check "web-parity rejects a placeholder candidate" ok ||
	check "web-parity rejects a placeholder candidate" "exit $rc"

# 3. The production outputs were not touched.
[ "$(fingerprint)" = "$before" ] && check "production binaries unchanged" ok ||
	check "production binaries unchanged" "changed"

[ "$fails" -eq 0 ] || { echo "server-bin.test: $fails failed"; exit 1; }
echo "server-bin.test: all passed"
