#!/usr/bin/env bash
# Link Rust's Windows GNU/LLVM target with Zig's bundled MinGW runtime.
set -euo pipefail
args=()
for arg in "$@"; do
	case "$arg" in
	-Wl,*.def) args+=("${arg#-Wl,}") ;;
	# Zig supplies these startup and runtime libraries itself.
	-nolibc | --unwindlib=none | --target=* | -lmsvcrt | -lmingw*) ;;
	-lwindows*)
		# windows-targets ships static import archives. Zig otherwise searches
		# only for DLLs after rustc's -Bdynamic.
		for path in "$@"; do
			if [[ -f "$path/lib${arg#-l}.a" ]]; then
				args+=("$path/lib${arg#-l}.a")
				continue 2
			fi
		done
		args+=("$arg")
		;;
	*) args+=("$arg") ;;
	esac
done
exec "${ZIG:-zig}" cc -target "$NEO_WINDOWS_ZIG_TARGET" "${args[@]}"
