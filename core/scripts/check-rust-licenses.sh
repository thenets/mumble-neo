#!/usr/bin/env bash
# Compare the generated inventory with the reviewed baseline.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if [ "$#" -gt 1 ]; then
	echo 'Usage: core/scripts/check-rust-licenses.sh [baseline]' >&2
	exit 2
fi
baseline="${1:-$root/licenses/core/CRATES-LICENSES.tsv}"
if [ ! -f "$baseline" ]; then
	echo "Rust license baseline missing: $baseline" >&2
	echo 'Generate it with core/scripts/rust-licenses.py and review it before adding it.' >&2
	exit 1
fi

report="$(mktemp "${TMPDIR:-/tmp}/mumble-neo-rust-licenses.XXXXXX")"
trap 'rm -f -- "$report"' EXIT
python3 "$core_dir/scripts/rust-licenses.py" > "$report"
if ! diff -u -- "$baseline" "$report"; then
	echo 'The Rust license inventory differs from the baseline. Review the diff and regenerate the baseline.' >&2
	exit 1
fi
