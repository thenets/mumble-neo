#!/usr/bin/env bash
# One recorded client scenario against two server binaries, transcripts compared.
#
#   make parity GO_SERVER=server/bin/mumble-neo RUST_SERVER=core/target/release/mumble-neo CASE=join-admission
#   scripts/rust-port/parity-case.sh CASE GO_SERVER RUST_SERVER
#   REPEAT=10 make parity ...        run the comparison 10 times; every one must match
#
# What happens, per run:
#   1. server/test/parity (the client; it speaks the protocol by itself) is
#      built once.
#   2. Each binary is started on its own free port with a fresh data dir and
#      the flags the case asks for (`parity -case X -server-args`).
#   3. The client runs the case against each and writes a transcript: per
#      connection, every frame sent and received in order with its req and
#      state_version, the Reject reasons, the close codes and messages, and
#      the request/reply pairs. Random values (challenges, keys, signatures,
#      clocks) are replaced by <random>.
#   4. The two transcripts are diffed. Equal: PASS. Different: FAIL with the
#      diff, reference (Go) as `-`, candidate (Rust) as `+`.
#
# A server that cannot do a step (the Rust server has no WebTransport yet)
# fails the case; the failure is in the diff, never hidden.
#
# The names are explicit paths on purpose: this is the one command that runs
# two binaries side by side, so it takes no NEO_SERVER_BIN. Exit status: 0 when
# every run matched, 1 when one differed, 2 when it could not run.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"

case_name="${1:-${CASE:-join-admission}}"
go_server="${2:-${GO_SERVER:-$root/server/bin/mumble-neo}}"
rust_server="${3:-${RUST_SERVER:-$root/core/target/release/mumble-neo}}"
repeat="${REPEAT:-1}"
[[ "$repeat" =~ ^[1-9][0-9]*$ ]] || { echo "parity: REPEAT must be a positive number" >&2; exit 2; }

for b in "$go_server" "$rust_server"; do
	{ [ -f "$b" ] && [ -x "$b" ]; } || { echo "parity: $b is not an executable file" >&2; exit 2; }
done

work="$(safe_mktemp_dir)"
pid=""
cleanup() {
	[ -z "$pid" ] || { kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; }
	safe_rm_tmp "$work"
}
trap cleanup EXIT

client="$work/parity-client"
(cd "$root/server" && CGO_ENABLED=0 go build -o "$client" ./test/parity) || { echo "parity: the client does not build" >&2; exit 2; }
"$client" -list | tr ' ' '\n' | grep -qx -- "$case_name" || { echo "parity: unknown case '$case_name' (cases: $("$client" -list))" >&2; exit 2; }
server_args="$("$client" -case "$case_name" -server-args)"

# transcript NAME BINARY -> $work/NAME.txt; the client's exit status.
transcript() {
	local name="$1" bin="$2" port i rc
	port="$("$root/scripts/free-port.sh")"
	mkdir -p "$work/$name-data"
	# shellcheck disable=SC2086 # the case's flags are a word list
	"$bin" -listen "127.0.0.1:$port" -data-dir "$work/$name-data" -mumble-classic=false $server_args >"$work/$name.log" 2>&1 &
	pid=$!
	for i in $(seq 200); do
		curl -ksf -o /dev/null "https://127.0.0.1:$port/healthz" && break
		kill -0 "$pid" 2>/dev/null || { echo "parity: $name server exited at start; log:" >&2; cat "$work/$name.log" >&2; pid=""; return 3; }
		sleep 0.05
	done
	"$client" -url "https://127.0.0.1:$port/neo/v1" -case "$case_name" -out "$work/$name.txt" 2>"$work/$name.client.log"
	rc=$?
	kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""
	return "$rc"
}

echo "parity: case $case_name, reference $go_server, candidate $rust_server, $repeat run(s)"
failed=0
for n in $(seq "$repeat"); do
	transcript ref "$go_server"; rc_ref=$?
	transcript cand "$rust_server"; rc_cand=$?
	if [ "$rc_ref" = 3 ]; then echo "parity: the reference server does not start; nothing to compare"; exit 2; fi
	if [ "$rc_ref" = 2 ]; then echo "parity: could not run"; exit 2; fi
	if [ "$rc_cand" = 3 ]; then
		# A candidate that does not start (a flag it does not know yet) fails the case.
		echo "run $n: FAIL: the candidate server exited at start (its log is above)"
		echo "parity: $case_name FAIL"
		exit 1
	fi
	if [ "$rc_cand" = 2 ]; then echo "parity: could not run"; exit 2; fi
	if [ "$rc_ref" != 0 ]; then
		echo "parity: the REFERENCE client run failed (exit $rc_ref); the case or the reference is broken:"
		cat "$work/ref.client.log"
		exit 2
	fi
	if cmp -s "$work/ref.txt" "$work/cand.txt"; then
		echo "run $n: PASS ($(wc -l <"$work/ref.txt" | tr -d ' ') transcript lines)"
	else
		failed=$((failed + 1))
		echo "run $n: FAIL (candidate client exit $rc_cand)"
		diff -u --label "reference $go_server" --label "candidate $rust_server" "$work/ref.txt" "$work/cand.txt" | sed 's/^/    /' | head -60
		[ "$repeat" = 1 ] || break
	fi
done

if [ "$failed" = 0 ]; then
	echo "parity: $case_name PASS ($repeat of $repeat runs equal)"
	[ -z "${PARITY_SHOW:-}" ] || cat "$work/ref.txt"
	exit 0
fi
echo "parity: $case_name FAIL"
exit 1
