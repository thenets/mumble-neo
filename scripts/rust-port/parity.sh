#!/usr/bin/env bash
# The parity command: runs the same cases against a reference server binary
# (Go) and a candidate (Rust, or Go again) and prints, per case, whether the
# observable output is byte for byte the same.
#
#   scripts/rust-port/parity.sh                      Go vs Rust (SERVER_IMPL=rust)
#   PARITY_CAND_BIN=server/bin/mumble-neo scripts/rust-port/parity.sh   Go vs Go
#
#   PARITY_REF_BIN / PARITY_CAND_BIN   binaries (default: server-bin.sh for
#                                      SERVER_IMPL=go and SERVER_IMPL=rust)
#   PARITY_STRICT=1   exit 1 when any case differs (default: exit 0 and
#                     report; a missing binary or a reference that does not
#                     start is always an error)
#
# A case that differs is printed as FAIL with a diff of reference (-) and
# candidate (+). Nothing is hidden: the cases the Rust server has not
# implemented yet show up as FAIL until it does. Normalised before comparing:
# the `uptime_s` value of /healthz, the Date header, and in /api/v1/info the
# port, the backend, the certificate hashes and the value (not the presence or format) of
# certNotAfter: each server makes its own certificate.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
here="$root/scripts/rust-port"

# The resolver is asked per implementation; an exported NEO_SERVER_BIN would
# answer both with the same file, so it is not used here: this command is the
# one that compares two binaries (PARITY_REF_BIN / PARITY_CAND_BIN).
ref="${PARITY_REF_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=go "$here/server-bin.sh")}"
cand="${PARITY_CAND_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=rust "$here/server-bin.sh")}"
for b in "$ref" "$cand"; do
	[ -x "$b" ] || { echo "parity: $b is not an executable file; build it: scripts/rust-port/server-bin.sh --build (SERVER_IMPL=go or rust)" >&2; exit 2; }
done

work="$(safe_mktemp_dir)"
pids=""
cleanup() {
	for p in $pids; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
	safe_rm_tmp "$work"
}
trap cleanup EXIT

start() { # name bin -> port in $work/<name>.port
	local name="$1" bin="$2" port i
	port="$("$root/scripts/free-port.sh")"
	mkdir -p "$work/$name-data"
	"$bin" -listen "127.0.0.1:$port" -data-dir "$work/$name-data" -mumble-classic=false >"$work/$name.log" 2>&1 &
	pids="$pids $!"
	for i in $(seq 200); do
		curl -ksf -o /dev/null "https://127.0.0.1:$port/healthz" && { echo "$port" >"$work/$name.port"; return 0; }
		sleep 0.05
	done
	echo "parity: $name server ($bin) did not answer /healthz; log:" >&2
	cat "$work/$name.log" >&2
	exit 2
}
start ref "$ref"
start cand "$cand"
dead_port="$("$root/scripts/free-port.sh")"

# One observation of one server: $1 = name (ref|cand), $2 = binary, $3 = case.
http() { # port, curl args... -> status, selected headers, body
	local port="$1"; shift
	local path="$1"; shift
	curl -ks -D "$work/h" -o "$work/b" "$@" "https://127.0.0.1:$port$path"
	head -1 "$work/h" | tr -d '\r' | awk '{print "status " $2}'
	tr -d '\r' <"$work/h" | tail -n +2 | grep -i -E '^(content-type|cache-control|allow|access-control-allow-origin):' | tr 'A-Z' 'a-z' | sort
	echo "--- body"
	# With -I curl writes the headers into the -o file too; a HEAD has no body.
	case " $* " in *" -I "*) return 0 ;; esac
	sed -E -e 's/"uptime_s":[0-9]+/"uptime_s":N/' \
		-e 's/"backend":"(go|rust)"/"backend":"IMPLEMENTATION"/' \
		-e 's/"certHashes":\[[^]]*\]/"certHashes":[H]/' \
		-e 's/"certNotAfter":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z"/"certNotAfter":"T"/' \
		-e 's#https://127\.0\.0\.1:[0-9]+#https://127.0.0.1:PORT#' "$work/b"
}
observe() {
	local bin="$2" port; port="$(cat "$work/$1.port")"
	case "$3" in
		version) "$bin" -version; echo "exit $?" ;;
		version-double-dash) "$bin" --version; echo "exit $?" ;;
		unknown-flag) "$bin" -no-such-flag >/dev/null 2>&1; echo "exit $?" ;;
		healthcheck-up) "$bin" -healthcheck -listen "127.0.0.1:$port" 2>&1; echo "exit $?" ;;
		healthcheck-down) "$bin" -healthcheck -listen "127.0.0.1:$dead_port" >/dev/null 2>&1; echo "exit $?" ;;
		healthz-get) http "$port" /healthz ;;
		healthz-head) http "$port" /healthz -I ;;
		healthz-post) http "$port" /healthz -X POST ;;
		healthz-query) http "$port" '/healthz?probe=1' ;;
		api-unknown) http "$port" /api/v1/nope ;;
		api-info) http "$port" /api/v1/info ;;
		spa-root) http "$port" / ;;
	esac
}
cases="version version-double-dash unknown-flag healthcheck-up healthcheck-down healthz-get healthz-head healthz-post healthz-query api-unknown api-info spa-root"

pass=0; fail=0; failed=""
for c in $cases; do
	observe ref "$ref" "$c" >"$work/ref.out" 2>&1
	observe cand "$cand" "$c" >"$work/cand.out" 2>&1
	if cmp -s "$work/ref.out" "$work/cand.out"; then
		printf 'PASS  %s\n' "$c"; pass=$((pass + 1))
	else
		printf 'FAIL  %s\n' "$c"; fail=$((fail + 1)); failed="$failed $c"
		diff -u --label "reference ($ref)" --label "candidate ($cand)" "$work/ref.out" "$work/cand.out" | sed 's/^/        /' | head -40
	fi
done
echo
echo "parity: $pass passed, $fail differ (reference $ref, candidate $cand)"
[ "$fail" -eq 0 ] || echo "parity: not passing yet:$failed"
[ "$fail" -eq 0 ] || [ "${PARITY_STRICT:-0}" != 1 ] || exit 1
exit 0
