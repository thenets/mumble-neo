#!/usr/bin/env bash
# Stage the Rust C library for .NET RIDs. See core/scripts/README.md.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../core/scripts/common.sh"

host_rid() {
	local os arch
	case "$(uname -s)" in
	Darwin) os=osx ;;
	Linux) os=linux ;;
	MINGW* | MSYS* | CYGWIN*) os=win ;;
	*) echo 'Unsupported host. Pass a .NET RID explicitly.' >&2; return 1 ;;
	esac
	case "${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-$(uname -m)}}" in
	arm64 | aarch64 | ARM64) arch=arm64 ;;
	x86_64 | AMD64) arch=x64 ;;
	*) echo 'Unsupported host architecture. Pass a .NET RID explicitly.' >&2; return 1 ;;
	esac
	printf '%s-%s\n' "$os" "$arch"
}

rid_target() {
	case "$1" in
	osx-arm64) echo aarch64-apple-darwin ;;
	osx-x64) echo x86_64-apple-darwin ;;
	linux-arm64) echo aarch64-unknown-linux-gnu ;;
	linux-x64) echo x86_64-unknown-linux-gnu ;;
	win-arm64) echo aarch64-pc-windows-msvc ;;
	win-x64) echo x86_64-pc-windows-msvc ;;
	*) echo "Unknown .NET RID: $1" >&2; return 2 ;;
	esac
}

build_linux_cross() (
	local target="$1" target_dir="$2" arch tools key zig_cmd linker_probe
	arch="${target%%-*}"
	key="${target//-/_}"
	export NEO_LINUX_ZIG_TARGET="$arch-linux-gnu.${GLIBC:-2.34}"
	if ! zig_cmd="$(command -v "${ZIG:-zig}")"; then
		echo "Zig is required to cross-build $target. Install zig or set ZIG." >&2
		return 1
	fi
	zig_cmd="$(cd "$(dirname "$zig_cmd")" && pwd -P)/$(basename "$zig_cmd")"
	export NEO_LINUX_ZIG="$zig_cmd"
	export NEO_LINUX_ZIG_SKIP_A53_FIX=0
	if [ "$arch" = aarch64 ]; then
		linker_probe="$("$zig_cmd" cc -target "$NEO_LINUX_ZIG_TARGET" -Wl,--fix-cortex-a53-843419 \
			-shared -nostdlib -### -x c - </dev/null 2>&1 || true)"
		case "$linker_probe" in
		*'unsupported linker arg: --fix-cortex-a53-843419'*)
			export NEO_LINUX_ZIG_SKIP_A53_FIX=1
			echo '==> Zig linker does not support the Cortex-A53 843419 workaround' >&2
			;;
		esac
	fi

	# Use executable wrappers for both rustc and C build scripts such as ring.
	# Keep separate paths per glibc target so Cargo sees linker changes.
	tools="$target_dir/zig/$NEO_LINUX_ZIG_TARGET"
	mkdir -p "$tools"
	cat >"$tools/cc" <<'EOF'
#!/bin/sh
# The cc crate passes a Clang target triple that would override Zig's glibc target.
n=$#
skip=false
for arg in "$@"; do
	if [ "$skip" = true ]; then
		skip=false
		continue
	fi
	case "$arg" in
	--target=* | -target=*) ;;
	--target | -target) skip=true ;;
	-Wl,--fix-cortex-a53-843419)
		if [ "${NEO_LINUX_ZIG_SKIP_A53_FIX:-0}" = 0 ]; then
			set -- "$@" "$arg"
		fi
		;;
	*) set -- "$@" "$arg" ;;
	esac
done
shift "$n"
exec "$NEO_LINUX_ZIG" cc -target "$NEO_LINUX_ZIG_TARGET" "$@"
EOF
	cat >"$tools/ar" <<'EOF'
#!/bin/sh
exec "$NEO_LINUX_ZIG" ar "$@"
EOF
	chmod +x "$tools/cc" "$tools/ar"
	export "CARGO_TARGET_$(printf '%s' "$key" | tr '[:lower:]' '[:upper:]')_LINKER=$tools/cc"
	export "CC_$key=$tools/cc" "AR_$key=$tools/ar"
	build_rust_library "$target" "$target_dir"
)

build_windows_cross() (
	local target="$1" target_dir="$2" key="${1//-/_}" cc="$root/dotnet/scripts/windows-rust-cc.sh"
	export NEO_WINDOWS_ZIG_TARGET="${target%%-*}-windows-gnu"
	export "CARGO_TARGET_$(printf '%s' "$key" | tr '[:lower:]' '[:upper:]')_LINKER=$cc"
	export "CC_$key=$cc"
	mkdir -p "$target_dir/zig"
	cat >"$target_dir/zig/windows-ar" <<'EOF'
#!/bin/sh
exec "${ZIG:-zig}" ar "$@"
EOF
	chmod +x "$target_dir/zig/windows-ar"
	export "AR_$key=$target_dir/zig/windows-ar"
	build_rust_library "$target" "$target_dir"
)

build_rust_library() (
	cd "$core_dir"
	cargo rustc --locked --release --jobs 1 -p neo-ffi --lib --crate-type cdylib \
		--target "$1" --target-dir "$2"
)

if [ "${1:-}" = --help ]; then
	echo 'Usage: dotnet/scripts/libneo-rs.sh [host|osx-arm64|osx-x64|linux-arm64|linux-x64|win-arm64|win-x64] ...'
	exit 0
fi
if [ "$#" -eq 0 ]; then
	set -- host
fi
rids=("$@")
targets=()
host="$(host_rid 2>/dev/null || true)"
for i in "${!rids[@]}"; do
	if [ "${rids[$i]}" = host ]; then
		rids[i]="$(host_rid)"
	fi
	targets+=("$(rid_target "${rids[$i]}")")
done
require_workspace

out="$root/dotnet/native/libneo-rs"
libneo_headers="$core_dir/neo-ffi/include"
for i in "${!rids[@]}"; do
	rid="${rids[$i]}"
	target="${targets[$i]}"
	case "$rid" in
	osx-*) built=libneo.dylib; library=libneo.dylib ;;
	linux-*) built=libneo.so; library=libneo.so ;;
	win-*) built=neo.dll; library=libneo.dll ;;
	esac
	if [[ "$rid" = win-* && "${NEO_WINDOWS_ZIG:-0}" = 1 ]]; then
		target="${target%-msvc}-gnullvm"
	fi
	echo "==> Rust libneo shared library ($rid, $target)"
	if [[ "$target" = *-windows-gnullvm ]]; then
		build_windows_cross "$target" "$out/cargo"
	elif [[ "$rid" = linux-* && "$rid" != "$host" ]]; then
		build_linux_cross "$target" "$out/cargo"
	else
		build_rust_library "$target" "$out/cargo"
	fi
	artifact="$out/cargo/$target/release/$built"
	test -s "$artifact"
	mkdir -p "$out/$rid/include"
	cp "$artifact" "$out/$rid/$library"
	cp "$libneo_headers/libneo.h" "$libneo_headers/module.modulemap" "$out/$rid/include/"
	echo "==> $out/$rid/$library"
done
