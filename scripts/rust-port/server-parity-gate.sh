#!/usr/bin/env bash
# Protocol comparison of two explicitly selected executables. Go tooling is
# confined to the server reference and its protocol clients under internal/.
set -euo pipefail
if [ "$#" -ne 2 ]; then
	echo "usage: $0 GO_SERVER RUST_SERVER" >&2
	exit 2
fi
root="$(cd "$(dirname "$0")/../.." && pwd)"
go_server="$(env -u SERVER_IMPL NEO_SERVER_BIN="$1" "$root/scripts/rust-port/server-bin.sh")"
rust_server="$(env -u SERVER_IMPL NEO_SERVER_BIN="$2" "$root/scripts/rust-port/server-bin.sh")"
if [ "$go_server" -ef "$rust_server" ]; then
	echo 'The Go reference and production Rust server must be separate executables.' >&2
	exit 2
fi
go version -m "$go_server" >/dev/null
if go version -m "$rust_server" >/dev/null 2>&1; then
	echo 'The production executable is a Go binary.' >&2
	exit 2
fi

run_named() {
	local package=$1 name=$2 count=$3 timeout=$4
	go test -json -count="$count" -timeout="$timeout" "$package" -run "^${name}$" \
		| awk -v name="$name" -v want="$count" '
			{ print }
			/"Action":"pass"/ && index($0, "\"Test\":\"" name "\"") { passed++ }
			END {
				if (passed != want) {
					printf "%s: expected %d completed tests, got %d\n", name, want, passed > "/dev/stderr"
					exit 1
				}
			}'
}

for server in "$go_server" "$rust_server"; do
	printf 'Server %s\n' "$server"
	"$server" -version
	openssl dgst -sha256 "$server"
	(
		cd "$root/server"
		NEO_SERVER_BIN="$server" run_named ./internal/session TestScreenShareRejects 1 3m
		NEO_SERVER_BIN="$server" run_named ./internal/mumble/classictest TestServerBinaryClassic 1 3m
	)
done
(
	cd "$root/server"
	NEO_SERVER_BIN="$go_server" NEO_OBSERVE_CLASSIC_SHUTDOWN=1 \
		run_named ./internal/mumble/classictest TestClassicShutdownDeparture 5 2m
	NEO_SERVER_BIN="$rust_server" NEO_OBSERVE_CLASSIC_SHUTDOWN=0 \
		run_named ./internal/mumble/classictest TestClassicShutdownDeparture 5 2m
)
