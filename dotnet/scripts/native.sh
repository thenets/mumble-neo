#!/usr/bin/env bash
# Build the native libraries of the .NET clients (windows/, linux/) into
# dotnet/native/<rid>/ (gitignored):
#
#   win-arm64, win-x64   libneo.dll (+ libneo.lib import library), opus.dll
#                        (+ opus.lib) and neovpx.dll (+ neovpx.lib),
#                        cross-compiled on this host with zig cc
#   linux-arm64,         libneo.so, libopus.so and libneovpx.so, cross-compiled
#   linux-x64            with zig cc against glibc 2.34 (aarch64/x86_64-linux-gnu.2.34)
#   osx-arm64 / osx-x64  libneo.dylib, libopus.dylib and libneovpx.dylib for the
#                        host, which the portable tests (make dotnet-test) load
#
# libneo is server/cmd/libneo as a shared library (go build -buildmode=c-shared,
# cgo with zig cc as the C compiler for the Windows and Linux targets); opus
# is the libopus 1.5.2 vendored for the Mac in macos/Sources/COpus, built with the same config/config.h (float, portable C,
# no SIMD, no DNN), plus dotnet/scripts/neo_opus_ctl.c (non-variadic ctl
# wrappers C# can call). neovpx is the VP9 codec: libvpx (a pinned release
# tarball, downloaded once into dotnet/native/src/ and checked against its
# SHA-256; VP9 only, realtime, Neon on arm64, portable C on x64) linked with
# the shim dotnet/scripts/neo_vpx.c, whose neo_vpx_* functions (neo_vpx.h) are
# its only exports. Every library gets dotnet/native/<rid>/include/ with
# the hand-written libneo.h, the opus headers and neo_vpx.h.
#
# After each build the exports are checked: every neo_* function of libneo.h,
# the opus_* API and the neo_vpx_* functions (and nothing else from neovpx)
# must be exported. The host build also compiles and runs
# server/cmd/libneo/testdata/abi_check.c against libneo.dylib and
# dotnet/scripts/neo_vpx_test.c (encode, temporal layers, decode) against
# libneovpx.dylib.
#
#   dotnet/scripts/native.sh                  win-arm64 win-x64 linux-arm64 linux-x64 host
#   dotnet/scripts/native.sh win-arm64 host   only those (host = this host's rid)
#
# Environment: GO (go), ZIG (zig), LIBNEO_VERSION (default: git describe),
# JOBS (parallel C compiles, default: CPU count), GLIBC (the oldest glibc the
# Linux libraries run on, default 2.34: Ubuntu 22.04, Debian 12, Fedora 35).
# Needs curl (the libvpx tarball, once) and make.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
GO="${GO:-go}"
ZIG="${ZIG:-zig}"
glibc="${GLIBC:-2.34}"
version="${LIBNEO_VERSION:-$(cd "$root" && git describe --tags --always --dirty 2>/dev/null || echo dev)}"
jobs="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
opus="$root/macos/Sources/COpus"
out_root="$here/native"

host_rid() {
	local os arch
	case "$(uname -s)" in Darwin) os=osx ;; Linux) os=linux ;; *) echo "native.sh: unsupported host $(uname -s)" >&2; exit 1 ;; esac
	case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; x86_64) arch=x64 ;; *) echo "native.sh: unsupported arch $(uname -m)" >&2; exit 1 ;; esac
	echo "$os-$arch"
}

rids=("$@")
[ "${#rids[@]}" -gt 0 ] || rids=(win-arm64 win-x64 linux-arm64 linux-x64 host)
for i in "${!rids[@]}"; do [ "${rids[$i]}" = host ] && rids[$i]="$(host_rid)"; done

# A readobj that knows COFF (Homebrew's llvm is keg-only).
readobj=""
for c in llvm-readobj /opt/homebrew/opt/llvm/bin/llvm-readobj /opt/homebrew/opt/llvm@22/bin/llvm-readobj \
	/opt/homebrew/opt/llvm@20/bin/llvm-readobj /usr/local/opt/llvm/bin/llvm-readobj; do
	if command -v "$c" >/dev/null 2>&1; then readobj="$c"; break; fi
done

# The functions the hand-written header promises.
neo_symbols() { grep -oE '\bneo_[a-z_]+\(' "$root/server/cmd/libneo/libneo.h" | tr -d '(' | sort -u; }
opus_symbols() {
	printf '%s\n' opus_encoder_create opus_encoder_destroy opus_encode opus_encode_float opus_decoder_create \
		opus_decoder_destroy opus_decode opus_decode_float opus_get_version_string opus_strerror \
		opus_packet_get_nb_samples neo_opus_encoder_set neo_opus_encoder_get neo_opus_decoder_get
}

# The exported names of a library, one per line.
exports() {
	case "$1" in
	*.dll)
		[ -n "$readobj" ] || { echo "native.sh: no llvm-readobj (brew install llvm) to check $1" >&2; return 1; }
		"$readobj" --coff-exports "$1" | awk '$1 == "Name:" { print $2 }'
		;;
	*.dylib) nm -gU "$1" | awk '{ print $3 }' | sed 's/^_//' ;;
	*.so) nm -D --defined-only "$1" | awk '{ print $3 }' ;;
	esac
}

check_exports() { # lib, then the symbol lister
	local lib="$1" want missing
	want="$("$2")"
	missing="$(comm -23 <(echo "$want" | sort -u) <(exports "$lib" | sort -u))"
	if [ -n "$missing" ]; then
		echo "native.sh: ${lib#"$root"/} does not export:" $missing >&2
		return 1
	fi
	echo "    exports ok: $(echo "$want" | wc -l | tr -d ' ') checked, $(exports "$lib" | grep -cE '^(neo|opus)_') neo_/opus_ exported"
}

# Whether $1 is missing or older than any file under the rest.
stale() {
	local target="$1"; shift
	[ -e "$target" ] || return 0
	[ -n "$(find "$@" -type f -newer "$target" -print -quit)" ]
}

build_libneo() { # rid dir
	local rid="$1" dir="$2" goos goarch cc lib extld=""
	case "$rid" in
	win-arm64) goos=windows goarch=arm64 cc="$ZIG cc -target aarch64-windows-gnu" lib=libneo.dll ;;
	win-x64) goos=windows goarch=amd64 cc="$ZIG cc -target x86_64-windows-gnu" lib=libneo.dll ;;
	osx-arm64) goos=darwin goarch=arm64 cc="xcrun --sdk macosx clang -arch arm64" lib=libneo.dylib ;;
	osx-x64) goos=darwin goarch=amd64 cc="xcrun --sdk macosx clang -arch x86_64" lib=libneo.dylib ;;
	linux-x64) goos=linux goarch=amd64 cc="$ZIG cc -target x86_64-linux-gnu.$glibc" lib=libneo.so ;;
	linux-arm64) goos=linux goarch=arm64 cc="$ZIG cc -target aarch64-linux-gnu.$glibc" lib=libneo.so ;;
	*) echo "native.sh: unknown rid $rid" >&2; return 1 ;;
	esac
	case "$goos" in
	windows) extld="-Wl,--out-implib,$dir/libneo.lib" ;;
	darwin) extld="-Wl,-install_name,@rpath/libneo.dylib" ;;
	linux) extld="-Wl,-soname,libneo.so" ;;
	esac
	echo "==> libneo ($rid, $version): go build -buildmode=c-shared"
	(
		cd "$root/server"
		CGO_ENABLED=1 GOOS="$goos" GOARCH="$goarch" CC="$cc" \
			"$GO" build -buildmode=c-shared -trimpath \
			-ldflags "-s -w -X main.version=$version -extldflags=$extld" \
			-o "$dir/$lib" ./cmd/libneo
	)
	# Go writes its own header next to the library; the contract is the
	# hand-written one.
	[ -f "$dir/libneo.h" ] && mv "$dir/libneo.h" "$dir/obj/libneo.go.h"
	check_exports "$dir/$lib" neo_symbols
}

build_opus() { # rid dir
	local rid="$1" dir="$2" cc lib objdir flags=() link=()
	flags=(-O2 -DHAVE_CONFIG_H -I"$opus/config" -I"$opus/include" -I"$opus/celt" -I"$opus/silk"
		-I"$opus/silk/float" -I"$opus/src" -Wno-shorten-64-to-32 -w)
	case "$rid" in
	win-arm64) cc=("$ZIG" cc -target aarch64-windows-gnu) lib=opus.dll flags+=(-DDLL_EXPORT) ;;
	win-x64) cc=("$ZIG" cc -target x86_64-windows-gnu) lib=opus.dll flags+=(-DDLL_EXPORT) ;;
	osx-arm64) cc=(xcrun --sdk macosx clang -arch arm64) lib=libopus.dylib flags+=(-fvisibility=hidden) ;;
	osx-x64) cc=(xcrun --sdk macosx clang -arch x86_64) lib=libopus.dylib flags+=(-fvisibility=hidden) ;;
	linux-arm64) cc=("$ZIG" cc -target "aarch64-linux-gnu.$glibc") lib=libopus.so flags+=(-fvisibility=hidden -fPIC) ;;
	linux-x64) cc=("$ZIG" cc -target "x86_64-linux-gnu.$glibc") lib=libopus.so flags+=(-fvisibility=hidden -fPIC) ;;
	*) echo "native.sh: unknown rid $rid" >&2; return 1 ;;
	esac
	case "$rid" in
	win-*) link=(-shared -Wl,--out-implib,"$dir/opus.lib") ;;
	osx-*) link=(-dynamiclib -install_name @rpath/libopus.dylib) ;;
	linux-*) link=(-shared -Wl,-soname,libopus.so -lm) ;;
	esac
	if ! stale "$dir/$lib" "$opus" "$here/scripts/neo_opus_ctl.c" "$here/scripts/native.sh"; then
		echo "==> opus ($rid): up to date"
		check_exports "$dir/$lib" opus_symbols
		return
	fi
	echo "==> opus ($rid): libopus $(awk 'NR == 1 { print $2 }' "$opus/VERSION"), $jobs jobs"
	objdir="$dir/obj/opus"
	safe_rm_dir "$objdir" "$dir"
	mkdir -p "$objdir"
	# One object per source, named after its path (celt/bands.c -> celt_bands.o).
	(cd "$opus" && find celt silk src -name '*.c' | sort) >"$objdir/sources"
	echo "$here/scripts/neo_opus_ctl.c" >>"$objdir/sources"
	# xargs runs the compiles in parallel; each line is one source.
	export NEO_CC="${cc[*]}" NEO_CFLAGS="${flags[*]}" NEO_OPUS="$opus" NEO_OBJ="$objdir"
	xargs -P "$jobs" -n 1 sh -c '
		src="$1"; case "$src" in /*) path="$src" ;; *) path="$NEO_OPUS/$src" ;; esac
		obj="$NEO_OBJ/$(basename "$(dirname "$src")")_$(basename "$src" .c).o"
		exec $NEO_CC $NEO_CFLAGS -c "$path" -o "$obj"
	' sh <"$objdir/sources"
	"${cc[@]}" "${link[@]}" -o "$dir/$lib" "$objdir"/*.o
	check_exports "$dir/$lib" opus_symbols
}

# libvpx: a pinned release tarball, fetched once into dotnet/native/src/
# (checked against its SHA-256) and extracted there once per version.
vpx_version=1.17.0
vpx_sha256=1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a
vpx_url="https://github.com/webmproject/libvpx/archive/refs/tags/v$vpx_version.tar.gz"
vpx_src="$out_root/src/libvpx-$vpx_version"

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }

fetch_vpx() {
	local tar="$out_root/src/libvpx-$vpx_version.tar.gz" tmp
	mkdir -p "$out_root/src"
	if [ ! -f "$tar" ] || [ "$(sha256 "$tar")" != "$vpx_sha256" ]; then
		echo "==> libvpx $vpx_version: downloading $vpx_url"
		curl -fsSL --retry 3 -o "$tar.part" "$vpx_url"
		if [ "$(sha256 "$tar.part")" != "$vpx_sha256" ]; then
			echo "native.sh: $vpx_url: SHA-256 $(sha256 "$tar.part"), want $vpx_sha256" >&2
			return 1
		fi
		mv "$tar.part" "$tar"
		[ ! -e "$vpx_src" ] || safe_rm_dir "$vpx_src" "$out_root/src"
	fi
	# .extracted marks a complete extraction (and is the source's mtime for stale).
	if [ ! -f "$vpx_src/.extracted" ]; then
		[ ! -e "$vpx_src" ] || safe_rm_dir "$vpx_src" "$out_root/src"
		tmp="$out_root/src/.extract-$$"
		mkdir -p "$tmp"
		tar -xzf "$tar" -C "$tmp"
		mv "$tmp/libvpx-$vpx_version" "$vpx_src"
		safe_rm_dir "$tmp" "$out_root/src"
		touch "$vpx_src/.extracted"
	fi
}

vpx_symbols() { grep -oE '\bneo_vpx_[a-z_]+\(' "$here/scripts/neo_vpx.h" | tr -d '(' | sort -u; }

# A cc for libvpx's configure and make on a zig target: libvpx spells the
# AArch64 extensions it compiles single files for as -march=armv8.2-a+dotprod,
# zig as -mcpu=generic+v8_2a+dotprod.
zig_cc_wrapper() { # path target
	cat >"$1" <<EOF
#!/bin/sh
# -march=armv8-a -> -mcpu=generic+v8a, -march=armv8.2-a+dotprod -> -mcpu=generic+v8_2a+dotprod
n=\$#
for a in "\$@"; do
	case "\$a" in
	-march=armv*-a*)
		r="\${a#-march=armv}"; ver="\${r%%-a*}"; rest="\${r#*-a}"
		case "\$ver" in *.*) ver="\${ver%%.*}_\${ver#*.}" ;; esac
		a="-mcpu=generic+v\${ver}a\$rest" ;;
	esac
	set -- "\$@" "\$a"
done
shift \$n
exec "$ZIG" cc -target $2 "\$@"
EOF
	chmod +x "$1"
}

build_vpx() { # rid dir
	local rid="$1" dir="$2" objdir="$2/obj/vpx" tools="$2/obj/vpx-tools" lib target zt cc=() conf=() link=() libs=() cflags
	# libvpx compiled with hidden visibility: only the shim's neo_vpx_* get out.
	cflags="-fvisibility=hidden -ffunction-sections -fdata-sections"
	case "$rid" in
	win-arm64) target=arm64-win64-gcc zt=aarch64-windows-gnu lib=neovpx.dll ;;
	win-x64) target=generic-gnu zt=x86_64-windows-gnu lib=neovpx.dll ;;
	linux-arm64) target=arm64-linux-gcc zt="aarch64-linux-gnu.$glibc" lib=libneovpx.so ;;
	linux-x64) target=generic-gnu zt="x86_64-linux-gnu.$glibc" lib=libneovpx.so ;;
	osx-arm64) target=arm64-darwin20-gcc zt="" lib=libneovpx.dylib ;;
	osx-x64) target=generic-gnu zt="" lib=libneovpx.dylib ;;
	*) echo "native.sh: unknown rid $rid" >&2; return 1 ;;
	esac
	fetch_vpx
	if ! stale "$dir/$lib" "$vpx_src/.extracted" "$here/scripts/neo_vpx.c" "$here/scripts/neo_vpx.h" "$here/scripts/native.sh"; then
		echo "==> vpx ($rid): up to date"
		check_exports "$dir/$lib" vpx_symbols
		return
	fi
	mkdir -p "$tools"
	case "$rid" in
	osx-arm64) cc=(xcrun --sdk macosx clang -arch arm64) ;;
	osx-x64) cc=(xcrun --sdk macosx clang -arch x86_64) ;;
	*) zig_cc_wrapper "$tools/cc" "$zt"; cc=("$tools/cc") ;;
	esac
	# VP9 only, realtime, no tools; generic C (x86 SIMD needs nasm/yasm) except
	# AArch64, where the Neon (+dotprod/i8mm, picked at run time) code is
	# intrinsics. SVE is left out: rare in the clients' machines, and Windows on
	# Arm's SVE support is new. Threads: pthreads everywhere; on Windows zig
	# links mingw's winpthreads statically (the DLL imports only the UCRT and
	# kernel32). libvpx's own Win32 thread path does not build with mingw
	# (vpx_pthread.h uses EBUSY without errno.h).
	conf=(--target="$target" --disable-vp8 --enable-vp9 --disable-vp9-highbitdepth --disable-examples --disable-tools
		--disable-docs --disable-unit-tests --disable-install-docs --disable-install-bins --enable-pic --enable-static
		--disable-shared --enable-realtime-only --disable-webm-io --disable-libyuv --disable-sve --disable-sve2
		--enable-multithread --disable-debug --extra-cflags="$cflags")
	case "$rid" in
	win-*) link=(-shared -Wl,--out-implib,"$dir/neovpx.lib" -Wl,--gc-sections) ;;
	osx-*) link=(-dynamiclib -install_name @rpath/libneovpx.dylib -Wl,-dead_strip) ;;
	linux-*) link=(-shared -Wl,-soname,libneovpx.so -Wl,--gc-sections -Wl,--version-script,"$tools/exports.map")
		libs=(-lpthread -lm)
		{ echo "{ global:"; vpx_symbols | sed 's/$/;/'; echo "local: *; };"; } >"$tools/exports.map" ;;
	esac
	# Reconfigure only when the configure line (or the source) changed; make is
	# incremental otherwise.
	local line="$(printf '%q ' "${cc[@]}" "${conf[@]}") src=$vpx_version"
	if [ ! -f "$objdir/config.line" ] || [ "$(cat "$objdir/config.line")" != "$line" ] ||
		[ "$vpx_src/.extracted" -nt "$objdir/config.line" ]; then
		echo "==> vpx ($rid): configure libvpx $vpx_version --target=$target"
		[ ! -e "$objdir" ] || safe_rm_dir "$objdir" "$dir"
		mkdir -p "$objdir"
		if ! (cd "$objdir" && CC="${cc[*]}" CXX="${cc[*]}" LD="${cc[*]}" AS="${cc[*]}" AR="$ZIG ar" NM="$ZIG nm" STRIP=true \
			"$vpx_src/configure" "${conf[@]}" >"$objdir/configure.log" 2>&1); then
			tail -30 "$objdir/configure.log" >&2
			echo "native.sh: libvpx configure failed ($rid); see ${objdir#"$root"/}/configure.log and config.log" >&2
			return 1
		fi
		echo "$line" >"$objdir/config.line"
	fi
	echo "==> vpx ($rid): make libvpx ($(awk '/^#define (HAVE_NEON|CONFIG_MULTITHREAD|HAVE_PTHREAD_H) / { printf "%s=%s ", $2, $3 }' "$objdir/vpx_config.h" | sed 's/ $//'), $jobs jobs)"
	if ! make -C "$objdir" -j "$jobs" libvpx.a >"$objdir/make.log" 2>&1; then
		tail -30 "$objdir/make.log" >&2
		echo "native.sh: libvpx make failed ($rid); see ${objdir#"$root"/}/make.log" >&2
		return 1
	fi
	"${cc[@]}" -O2 -Wall -Werror -fvisibility=hidden -fPIC -I"$objdir" -I"$vpx_src" -c "$here/scripts/neo_vpx.c" -o "$objdir/neo_vpx.o"
	"${cc[@]}" "${link[@]}" -o "$dir/$lib" "$objdir/neo_vpx.o" "$objdir/libvpx.a" ${libs[@]+"${libs[@]}"}
	check_exports "$dir/$lib" vpx_symbols
	local extra
	extra="$(exports "$dir/$lib" | grep -vE '^neo_vpx_' || true)"
	if [ -n "$extra" ]; then
		echo "native.sh: ${dir#"$root"/}/$lib exports more than neo_vpx_*:" $extra >&2
		return 1
	fi
}

vpx_test() { # dir
	local dir="$1"
	echo "==> vpx: neo_vpx_test.c ($(host_rid))"
	cc -O2 -Wall -Werror -I "$dir/include" "$here/scripts/neo_vpx_test.c" \
		-L "$dir" -lneovpx -Wl,-rpath,"$dir" -o "$dir/obj/neo_vpx_test"
	"$dir/obj/neo_vpx_test"
}

abi_check() { # dir
	local dir="$1"
	echo "==> libneo: ABI check (abi_check.c against libneo.h, $(host_rid))"
	cc -Wall -Werror -I "$dir/include" "$root/server/cmd/libneo/testdata/abi_check.c" \
		-L "$dir" -lneo -Wl,-rpath,"$dir" -o "$dir/obj/abi_check"
	"$dir/obj/abi_check"
}

for rid in "${rids[@]}"; do
	dir="$out_root/$rid"
	mkdir -p "$dir/obj" "$dir/include"
	build_libneo "$rid" "$dir"
	build_opus "$rid" "$dir"
	build_vpx "$rid" "$dir"
	cp "$root/server/cmd/libneo/libneo.h" "$opus"/include/opus*.h "$here/scripts/neo_vpx.h" "$dir/include/"
	if [ "$rid" = "$(host_rid)" ]; then
		abi_check "$dir"
		vpx_test "$dir"
	fi
	echo "==> ${dir#"$root"/}: $(cd "$dir" && ls -- *.dll *.lib *.dylib *.so 2>/dev/null | tr '\n' ' ')"
done
