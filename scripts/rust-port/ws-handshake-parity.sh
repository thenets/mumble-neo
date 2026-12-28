#!/usr/bin/env bash
# Differential check of the WebSocket relay upgrade (GET /neo/v1/ws): the Go
# server (server/internal/transport/relay.go, with its WebSocket library) and
# the Rust server (core/neo-server/src/relay.rs) get the same malformed and
# conflicting handshakes, and the whole answer is compared: status line, every
# header but Date, Connection and Alt-Svc, and the body.
#
# Two parts:
#   1. one request per case, paced under the per-IP rate (2/s, burst 10):
#      malformed Sec-WebSocket-Key values (length, alphabet, padding, repeated
#      headers, quoting in the message) and Sec-WebSocket-Version values;
#   2. several errors at once, which must be reported in Go's order: method and
#      upgrade headers, subprotocol, shutdown, Origin 403, rate 429,
#      unauthenticated cap 503, then the library's own checks (version, key).
#      A request refused by the key check has already spent a rate token, so a
#      burst of malformed keys ends in 429 on both servers.
#
#   scripts/rust-port/ws-handshake-parity.sh
#   PARITY_REF_BIN / PARITY_CAND_BIN   binaries (default: server-bin.sh)
#   PARITY_SHOW=1                      print each case's answer too
#
# Exit 1 when a case differs, 2 when a server does not start.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
here="$root/scripts/rust-port"

ref="${PARITY_REF_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=go "$here/server-bin.sh")}"
cand="${PARITY_CAND_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=rust "$here/server-bin.sh")}"
for b in "$ref" "$cand"; do
	[ -x "$b" ] || { echo "ws-handshake-parity: $b is not an executable file" >&2; exit 2; }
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
	echo "ws-handshake-parity: $name server ($bin) did not answer /healthz; log:" >&2
	cat "$work/$name.log" >&2
	exit 2
}

# One upgrade request to one server: status, headers (sorted, lowercased names)
# and the body. A 101 has no body and the connection stays open, so curl is cut
# at one second and the answer is what arrived by then.
ask() { # name, curl args...
	local name="$1" port; shift
	port="$(cat "$work/$name.port")"
	curl -ks --http1.1 -m 1 -D "$work/h" -o "$work/b" "$@" "https://127.0.0.1:$port/neo/v1/ws" >/dev/null 2>&1
	head -1 "$work/h" | tr -d '\r' | awk '{print "status " $2}'
	tr -d '\r' <"$work/h" | tail -n +2 | grep -v '^$' | grep -vi -E '^(date|connection|alt-svc):' |
		awk -F: '{ n=tolower($1); sub(/^[^:]*:/, ""); print n ":" $0 }' | sort
	echo "--- body"
	cat "$work/b"
}

fail=0
total=0
# compare <name> <curl args...>: the same request to both, one line of result.
compare() {
	local name="$1"; shift
	ask ref "$@" >"$work/ref.out"
	ask cand "$@" >"$work/cand.out"
	total=$((total + 1))
	if diff -u "$work/ref.out" "$work/cand.out" >"$work/diff"; then
		echo "ok    $name  ($(head -1 "$work/ref.out"))"
		[ -z "${PARITY_SHOW:-}" ] || sed 's/^/        /' "$work/ref.out"
	else
		fail=$((fail + 1))
		echo "DIFF  $name"
		sed 's/^/        /' "$work/diff"
	fi
}

up=(-H "Connection: Upgrade" -H "Upgrade: websocket")
sub=(-H "Sec-WebSocket-Protocol: neo.v1")
v13=(-H "Sec-WebSocket-Version: 13")
good="dGhlIHNhbXBsZSBub25jZQ=="
evil=(-H "Origin: https://evil.example.com")

# --- part 1: one error at a time --------------------------------------------
start ref "$ref"
start cand "$cand"
echo "== part 1: malformed keys and versions (one request each, paced)"
# Each request spends a token (2/s, burst 10): 0.6 s between cases keeps the
# bucket from running dry.
pace() { sleep 0.6; }

k() { # name, key header value: a handshake that is right except for the key
	compare "$1" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $2"; pace
}
compare "key-good" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good"; pace
compare "key-absent" "${up[@]}" "${sub[@]}" "${v13[@]}"; pace
k "key-empty" ""
k "key-3-chars" "abc"
k "key-15-bytes" "dGhlIHNhbXBsZSBub25j"
k "key-16-bytes-unpadded" "AAAAAAAAAAAAAAAAAAAAAA"
k "key-16-bytes-zeros" "AAAAAAAAAAAAAAAAAAAAAA=="
k "key-17-bytes" "AAAAAAAAAAAAAAAAAAAAAAA="
k "key-18-bytes-24-chars" "AAAAAAAAAAAAAAAAAAAAAAAA"
k "key-24-chars-not-base64" "!!!!!!!!!!!!!!!!!!!!!!=="
k "key-urlsafe-alphabet" "____________________=="
k "key-nonzero-trailing-bits" "AAAAAAAAAAAAAAAAAAAAAB=="
k "key-padding-in-the-middle" "AAAAAAAAAA==AAAAAAAAAA=="
k "key-space-inside" "AAAAAAAAAAAA AAAAAAAAAA=="
k "key-padded-with-spaces" "  $good  "
k "key-quote-in-message" 'a"b'
k "key-backslash-in-message" 'a\b'
k "key-utf8-in-message" "ключ"
k "key-very-long" "$(head -c 300 /dev/zero | tr '\0' 'A')"
compare "key-twice-same" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good" -H "Sec-WebSocket-Key: $good"; pace
compare "key-twice-different-good" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good" -H "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=="; pace
compare "key-good-then-bad" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good" -H "Sec-WebSocket-Key: abc"; pace
compare "key-bad-then-good" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: abc" -H "Sec-WebSocket-Key: $good"; pace
compare "key-empty-then-good" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key;" -H "Sec-WebSocket-Key: $good"; pace
compare "key-good-then-empty" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good" -H "Sec-WebSocket-Key;"; pace

v() { # name, version header value(s)... : right except for the version
	local name="$1" args=() x; shift
	for x in "$@"; do args+=(-H "Sec-WebSocket-Version: $x"); done
	compare "$name" "${up[@]}" "${sub[@]}" "${args[@]}" -H "Sec-WebSocket-Key: $good"; pace
}
v "version-8" 8
v "version-empty" ""
v "version-0013" 013
v "version-padded" " 13 "
v "version-13-13-two-headers" 13 13
v "version-13-comma-13" "13, 13"
v "version-13-then-8" 13 8
v "version-8-then-13" 8 13
v "version-14" 14
compare "version-absent" "${up[@]}" "${sub[@]}" -H "Sec-WebSocket-Key: $good"; pace

# --- part 2: several errors at once ------------------------------------------
echo "== part 2: several errors at once (Go's order decides)"
compare "bad-version+bad-key" "${up[@]}" "${sub[@]}" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: abc"; pace
compare "bad-version+no-key" "${up[@]}" "${sub[@]}" -H "Sec-WebSocket-Version: 8"; pace
compare "no-version+bad-key" "${up[@]}" "${sub[@]}" -H "Sec-WebSocket-Key: abc"; pace
compare "no-version+no-key" "${up[@]}" "${sub[@]}"; pace
compare "bad-origin+bad-version" "${up[@]}" "${sub[@]}" "${evil[@]}" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: $good"; pace
compare "bad-origin+bad-key" "${up[@]}" "${sub[@]}" "${v13[@]}" "${evil[@]}" -H "Sec-WebSocket-Key: abc"; pace
compare "bad-origin+bad-version+bad-key" "${up[@]}" "${sub[@]}" "${evil[@]}" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: abc"; pace
compare "bad-origin+no-key" "${up[@]}" "${sub[@]}" "${v13[@]}" "${evil[@]}"; pace
compare "no-subprotocol+bad-version+bad-key" "${up[@]}" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: abc"; pace
compare "no-subprotocol+bad-origin" "${up[@]}" "${v13[@]}" "${evil[@]}" -H "Sec-WebSocket-Key: $good"; pace
compare "no-upgrade-header+bad-key" -H "Connection: Upgrade" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: abc"; pace
compare "post+bad-key+bad-origin" -X POST "${up[@]}" "${sub[@]}" "${v13[@]}" "${evil[@]}" -H "Sec-WebSocket-Key: abc"; pace

# --- part 2b: the rate limit against the key check ---------------------------
# Fresh servers (full bucket). Ten malformed-key requests spend ten tokens even
# though each is refused; everything after that, in the order checked, is 403
# for a foreign Origin (no token spent first) and 429 for the rest.
echo "== part 2b: a burst of malformed keys against the per-IP rate"
for p in $pids; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
pids=""
start ref "$ref"
start cand "$cand"
for i in 1 2 3 4 5 6 7 8 9 10; do
	compare "burst-$i-bad-key" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: abc"
done
compare "after-burst-bad-key" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: abc"
compare "after-burst-bad-version" "${up[@]}" "${sub[@]}" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: $good"
compare "after-burst-good" "${up[@]}" "${sub[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good"
compare "after-burst-bad-origin" "${up[@]}" "${sub[@]}" "${v13[@]}" "${evil[@]}" -H "Sec-WebSocket-Key: $good"
compare "after-burst-no-subprotocol" "${up[@]}" "${v13[@]}" -H "Sec-WebSocket-Key: $good"

echo
echo "$((total - fail)) of $total cases identical"
[ "$fail" = 0 ] || { echo "ws-handshake-parity: $fail case(s) differ" >&2; exit 1; }
