#!/usr/bin/env bash
# Clears SwiftPM's build products when the set of C headers changes.
#
# SwiftPM's build system caches explicit Clang modules for the C targets
# (COpus) and the binary target (LibNeo). When a header is added to or removed
# from an include/ directory, an incremental build keeps using the cached
# module, and Swift code that calls the new header fails with "cannot find
# ... in scope" until macos/.build is wiped. So this script stores a stamp of
# the header list (paths and contents) and, when the stamp changes, runs
# `swift package clean`. Package checkouts are kept, so the next build doesn't
# fetch again.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build="$root/.build"
stamp="$build/.headers-stamp"

now="$(
	cd "$root"
	{
		find Sources -path '*/include/*' -type f -print
		find Frameworks -name '*.h' -o -name '*.modulemap' 2>/dev/null
		# LibNeo.xcframework (the Rust core, scripts/libneo-rs.sh).
		find build/libneo-rs/LibNeo.xcframework -name '*.h' -o -name '*.modulemap' 2>/dev/null || true
	} | LC_ALL=C sort | while read -r f; do
		printf '%s %s\n' "$f" "$(shasum -a 256 <"$f" | cut -c1-16)"
	done | shasum -a 256 | cut -c1-64
)"

if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$now" ]; then
	exit 0
fi
if [ -d "$build" ]; then
	echo "==> C headers changed since the last build: swift package clean"
	# SwiftPM's own clean: removes the build products (out/, debug/, the module
	# caches) and keeps checkouts/, repositories/ and artifacts/.
	swift package --package-path "$root" clean
fi
mkdir -p "$build"
printf '%s\n' "$now" >"$stamp"
