#!/usr/bin/env bash
# Whether this host can build the native clients' libraries and run the
# shared .NET tests (make dotnet-native, dotnet-test): a .NET 9 SDK, zig (the
# linker for the cross-compiled Windows and Linux libraries), Rust (libneo,
# core/) and Go when make dotnet-test has to build its default server. Exit
# 0 when it can; otherwise print what is missing on one line and exit 1.
# scripts/gate.sh uses it to skip the dotnet-unit suite with that line
# instead of failing on a host without the toolchain.
#
#   dotnet/scripts/toolchain.sh           check
#   dotnet/scripts/toolchain.sh --dotnet  print the dotnet to use (exit 1 if none)
#
# dotnet is found as $DOTNET, then a `dotnet` on PATH whose SDKs include 9.x,
# then Homebrew's keg-only dotnet@9, then ~/.dotnet (dotnet-install.sh).
set -uo pipefail

has_sdk9() { "$1" --list-sdks 2>/dev/null | grep -qE '^9\.'; }

find_dotnet() {
	local c
	for c in "${DOTNET:-}" "$(command -v dotnet 2>/dev/null)" /opt/homebrew/opt/dotnet@9/bin/dotnet \
		/usr/local/opt/dotnet@9/bin/dotnet "$HOME/.dotnet/dotnet"; do
		[ -n "$c" ] && [ -x "$c" ] && has_sdk9 "$c" && { echo "$c"; return 0; }
	done
	return 1
}

if [ "${1:-}" = --dotnet ]; then
	find_dotnet || { echo "no .NET 9 SDK" >&2; exit 1; }
	exit 0
fi

find_dotnet >/dev/null || { echo "no .NET 9 SDK (brew install dotnet@9, or dotnet-install.sh --channel 9.0 into ~/.dotnet)"; exit 1; }
command -v "${ZIG:-zig}" >/dev/null 2>&1 || { echo "no zig on PATH (the C compiler for the Windows and Linux libraries: brew install zig)"; exit 1; }
PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
command -v cargo >/dev/null 2>&1 || { echo "no cargo (libneo is the Rust core in core/; install Rust, see core/scripts/README.md)"; exit 1; }
if [ -z "${NEO_SERVER_BIN:-}${SERVER_IMPL:-}" ]; then
	command -v "${GO:-go}" >/dev/null 2>&1 || { echo "no go on PATH (make dotnet-test builds its default test server with Go)"; exit 1; }
fi
case "$(uname -s)" in
Darwin) xcrun --sdk macosx --find clang >/dev/null 2>&1 || { echo "no Xcode command line tools (the host dylibs are built with clang)"; exit 1; } ;;
Linux) command -v "${CC:-cc}" >/dev/null 2>&1 || { echo "no C compiler (cc) for the host libraries"; exit 1; } ;;
*) echo "unsupported host $(uname -s): the portable tests run on macOS or Linux"; exit 1 ;;
esac
exit 0
