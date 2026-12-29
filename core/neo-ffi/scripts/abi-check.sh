#!/usr/bin/env bash
# Compile core/neo-ffi/tests/abi_check.c against core/neo-ffi/include/libneo.h,
# link it with the Rust shared library built for this host, and run it.
#
#   core/neo-ffi/scripts/abi-check.sh [<library directory>]
#
# With a directory (dotnet/scripts/native.sh passes its staged
# dotnet/native/<rid>/), the libneo found there is used and nothing is built.
# Without one, cargo builds neo-ffi into CARGO_TARGET_DIR (default
# core/target). The test binary goes into a fresh temporary directory that is
# removed at the end.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/common.sh"
# shellcheck source=scripts/lib/safe-rm.sh
source "$root/scripts/lib/safe-rm.sh"

include="$core_dir/neo-ffi/include"
if [ "$#" -gt 1 ]; then
	echo 'Usage: core/neo-ffi/scripts/abi-check.sh [<library directory>]' >&2
	exit 2
fi
if [ "$#" -eq 1 ]; then
	libdir="$(cd "$1" && pwd -P)"
else
	require_workspace
	target_dir="${CARGO_TARGET_DIR:-$core_dir/target}"
	(cd "$core_dir" && cargo rustc --locked --release -p neo-ffi --lib --crate-type cdylib \
		--target-dir "$target_dir")
	libdir="$target_dir/release"
fi

tmp="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$tmp"' EXIT
cc -std=c11 -Wall -Wextra -Werror -I "$include" "$core_dir/neo-ffi/tests/abi_check.c" \
	-L "$libdir" -lneo -Wl,-rpath,"$libdir" -o "$tmp/abi_check"
"$tmp/abi_check"
