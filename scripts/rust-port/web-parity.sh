#!/usr/bin/env bash
# HTTP parity of the Rust server's API and web client serving with the Go
# server's (server/internal/web), on a fixture web client that the script
# writes (no build output of the real client is read, and no browser runs):
# the same requests go to both servers started with -web-dir <fixture>, and
# the whole answer is compared: status line, every header but Date and
# Connection, and the body.
#
#   scripts/rust-port/web-parity.sh
#   PARITY_REF_BIN / PARITY_CAND_BIN   binaries (default: server-bin.sh)
#   PARITY_SHOW=1                      print each case's answer too
#
# Exit 1 when a case differs. What differs per server by nature (each one's
# certificates, UDP port and multipart boundary) is normalised and listed at
# the end, not hidden.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
here="$root/scripts/rust-port"

ref="${PARITY_REF_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=go "$here/server-bin.sh")}"
cand="${PARITY_CAND_BIN:-$(env -u NEO_SERVER_BIN SERVER_IMPL=rust "$here/server-bin.sh")}"
for b in "$ref" "$cand"; do
	[ -x "$b" ] || { echo "web-parity: $b is not an executable file" >&2; exit 2; }
done

work="$(safe_mktemp_dir)"
pids=""
cleanup() {
	for p in $pids; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
	safe_rm_tmp "$work"
}
trap cleanup EXIT

# --- the fixture web client -------------------------------------------------
web="$work/web"
mkdir -p "$web/assets" "$web/sub"
text() { head -c "$1" /dev/zero | tr '\0' "${2:-a}"; }
printf '<!doctype html>\n<html><head><meta charset="utf-8"><meta name="neo-ui-build" content="fx123"><title>fixture</title></head><body>app</body></html>\n' >"$web/index.html"
printf '{"id":"fx123"}\n' >"$web/ui-build.json"
{ printf '<svg xmlns="http://www.w3.org/2000/svg">'; text 2000 a; printf '</svg>\n'; } >"$web/favicon.svg"
{ printf 'Third party notices\n'; text 3000 b; } >"$web/THIRD_PARTY_NOTICES.txt"
{ printf 'console.log(1);\n'; text 3000 c; } >"$web/assets/app-AbC123.js"
printf 'console.log(2);\n' >"$web/assets/tiny-Xy9.js"
{ printf 'body{color:red}\n'; text 3000 ' '; } >"$web/assets/app-Zz1.css"
{ printf '\0asm\1\0\0\0'; text 3000 d; } >"$web/assets/df-Qq2.wasm"
{ printf 'wOF2\0\1\0\0'; text 1500 e; } >"$web/assets/font-Ww3.woff2"
{ printf '{"version":3,"mappings":"'; text 3000 f; printf '"}\n'; } >"$web/assets/app-AbC123.js.map"
printf '\0\1\2\3\4\5\6\7' >"$web/assets/model-Mm4.bin"
printf '\211PNG\r\n\032\n' >"$web/assets/pic-Pp5.png"
printf 'spaced' >"$web/assets/a b.js"
# Ten bytes, binary: the same type whether the extension is in a host's mime
# database (Go reads one where there is one) or not.
printf '01234\0\1\2\3\4' >"$web/assets/ten.bin"
printf 'plain' >"$web/assets/noext"
printf 'x' >"$web/sub/file.txt"
TZ=UTC touch -t 202401021504.05 "$web"/index.html "$web"/assets/ten.bin "$web"/assets/app-AbC123.js

start() { # name bin -> port in $work/<name>.port
	local name="$1" bin="$2" port i
	port="$("$root/scripts/free-port.sh")"
	mkdir -p "$work/$name-data"
	"$bin" -listen "127.0.0.1:$port" -data-dir "$work/$name-data" -web-dir "$web" -mumble-classic=false >"$work/$name.log" 2>&1 &
	pids="$pids $!"
	for i in $(seq 200); do
		curl -ksf -o /dev/null "https://127.0.0.1:$port/healthz" && { echo "$port" >"$work/$name.port"; return 0; }
		sleep 0.05
	done
	echo "web-parity: $name server ($bin) did not answer /healthz; log:" >&2
	cat "$work/$name.log" >&2
	exit 2
}
start ref "$ref"
start cand "$cand"

# One request to one server: status, all headers but Date/Connection (sorted,
# names lowercased), the body (text, or a hash if it is not text).
ask() { # name, path, curl args...
	local name="$1" path="$2" port; shift 2
	port="$(cat "$work/$name.port")"
	curl -ks --http1.1 --path-as-is -D "$work/h" -o "$work/b" "$@" "https://127.0.0.1:$port$path"
	# A gzip body differs byte for byte between Go's and Rust's compressors
	# (and so its length and the range of it): compare what it holds.
	local gz=0 skip='^(date|connection):'
	if tr -d '\r' <"$work/h" | grep -qi '^content-encoding: gzip$'; then
		gz=1; skip='^(date|connection|content-length|content-range):'
		echo "gzip: compare the decompressed body"
	fi
	head -1 "$work/h" | tr -d '\r' | awk '{print "status " $2}'
	tr -d '\r' <"$work/h" | tail -n +2 | grep -v '^$' | grep -vi -E "$skip" |
		awk -F: '{ n=tolower($1); sub(/^[^:]*:/, ""); print n ":" $0 }' | sort
	echo "--- body"
	case " $* " in *" -I "*) return 0 ;; esac
	if [ "$gz" = 1 ]; then
		if [ -n "$(head -c 10 "$work/b")" ] && [ "$(echo "$*" | grep -c Range)" = 0 ]; then
			gzip -dc <"$work/b" | shasum -a 256 | cut -d' ' -f1
		else
			echo "(a part of a gzip: not compared)"
		fi
		return 0
	fi
	if [ "$(wc -c <"$work/b")" -gt 4096 ] || [ "$(LC_ALL=C tr -d '[:print:][:space:]' <"$work/b" | wc -c)" -gt 0 ]; then
		echo "sha256 $(shasum -a 256 <"$work/b" | cut -d' ' -f1) $(wc -c <"$work/b") bytes"
	else
		sed -E -e 's/"uptime_s":[0-9]+/"uptime_s":N/' \
			-e 's#https://127\.0\.0\.1:[0-9]+#https://127.0.0.1:PORT#' "$work/b"
	fi
}

# Normalised: the certificates' hashes and expiry (each server makes its own;
# the keys and the number of hashes are compared), the UDP port in Alt-Svc,
# and the random multipart/byteranges boundary (60 hex digits in both, so the
# lengths still compare). The "relay" key of /api/v1/info is compared as it is.
norm() {
	sed -E -e 's/"certNotAfter":"[^"]*"/"certNotAfter":"T"/' \
		-e 's/"certHashes":\["[^"]*","[^"]*"\]/"certHashes":[H,H]/' \
		-e 's/"certHashes":\["[^"]*"\]/"certHashes":[H]/' \
		-e 's/^alt-svc: h3=":[0-9]+"/alt-svc: h3=":PORT"/' \
		-e 's/[0-9a-f]{60}/BOUNDARY/g'
}
# The Content-Length of an /api/v1/info answer depends on the host's port.
info_len() { case "$1" in /api/v1/info*) grep -v '^content-length:' ;; *) cat ;; esac; }

lm='Tue, 02 Jan 2024 15:04:05 GMT'
cases=(
	"healthz|/healthz"
	"healthz-head|/healthz|-I"
	"healthz-post|/healthz|-X|POST"
	"healthz-options|/healthz|-X|OPTIONS"
	"healthz-slash|/healthz/"
	"info|/api/v1/info"
	"info-host|/api/v1/info|-H|Host: voice.example.com:9443"
	"info-head|/api/v1/info|-I"
	"info-options|/api/v1/info|-X|OPTIONS"
	"info-post|/api/v1/info|-X|POST"
	"info-query|/api/v1/info?x=1"
	"api-unknown|/api/v1/nope"
	"api-post|/api/v2/x|-X|POST"
	"api-slash|/api/"
	"api-bare|/api"
	"api-bare-query|/api?x=1"
	"root|/"
	"root-head|/|-I"
	"root-post|/|-X|POST"
	"root-options|/|-X|OPTIONS"
	"root-put|/assets/tiny-Xy9.js|-X|PUT"
	"root-query|/?_ui=fx123"
	"index|/index.html"
	"route|/channel/3"
	"route-slash|/channel/3/"
	"route-deep|/a/b/c/d"
	"dir|/assets"
	"dir-slash|/assets/"
	"subfile|/sub/file.txt"
	"favicon|/favicon.svg"
	"favicon-gz|/favicon.svg|-H|Accept-Encoding: gzip, deflate, br"
	"notices|/THIRD_PARTY_NOTICES.txt"
	"notices-gz|/THIRD_PARTY_NOTICES.txt|-H|Accept-Encoding: gzip"
	"uibuild|/ui-build.json"
	"js|/assets/app-AbC123.js"
	"js-gz|/assets/app-AbC123.js|-H|Accept-Encoding: gzip"
	"js-gz-q0|/assets/app-AbC123.js|-H|Accept-Encoding: gzip;q=0, br"
	"js-gz-q|/assets/app-AbC123.js|-H|Accept-Encoding: br;q=1.0, gzip;q=0.8"
	"js-small-gz|/assets/tiny-Xy9.js|-H|Accept-Encoding: gzip"
	"css|/assets/app-Zz1.css"
	"wasm|/assets/df-Qq2.wasm"
	"wasm-gz|/assets/df-Qq2.wasm|-H|Accept-Encoding: gzip"
	"woff2|/assets/font-Ww3.woff2"
	"woff2-gz|/assets/font-Ww3.woff2|-H|Accept-Encoding: gzip"
	"map|/assets/app-AbC123.js.map"
	"map-gz|/assets/app-AbC123.js.map|-H|Accept-Encoding: gzip"
	"bin|/assets/model-Mm4.bin"
	"png|/assets/pic-Pp5.png"
	"noext|/assets/noext"
	"space|/assets/a%20b.js"
	"missing-js|/assets/gone-123.js"
	"missing-css|/gone.css"
	"missing-head|/assets/gone.js|-I"
	"relay-path|/neo/v1/ws"
	"relay-no-subprotocol|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 13|-H|Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="
	"relay-no-version|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Protocol: neo.v1"
	"relay-bad-version|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 8|-H|Sec-WebSocket-Protocol: neo.v1"
	"relay-no-key|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 13|-H|Sec-WebSocket-Protocol: neo.v1"
	"relay-bad-origin|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 13|-H|Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==|-H|Sec-WebSocket-Protocol: neo.v1|-H|Origin: https://evil.example.com"
	"relay-post|/neo/v1/ws|-X|POST"
	"relay-upgrade|/neo/v1/ws|-m|1|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 13|-H|Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==|-H|Sec-WebSocket-Protocol: neo.v1"
	"session-path|/neo/v1"
	"clean-dots|/a/../healthz"
	"clean-dots-query|/a/../healthz?x=1&y=2"
	"clean-double|//assets//tiny-Xy9.js"
	"clean-head|/a/../x|-I"
	"clean-post|/a/../x|-X|POST"
	"clean-encoded|/%61/../b"
	"bad-escape|/%zz"
	"range|/assets/ten.bin|-H|Range: bytes=2-4"
	"range-open|/assets/ten.bin|-H|Range: bytes=7-"
	"range-suffix|/assets/ten.bin|-H|Range: bytes=-3"
	"range-long|/assets/ten.bin|-H|Range: bytes=8-100"
	"range-whole|/assets/ten.bin|-H|Range: bytes=-100"
	"range-none|/assets/ten.bin|-H|Range: bytes=10-"
	"range-bad|/assets/ten.bin|-H|Range: bytes=5-2"
	"range-unit|/assets/ten.bin|-H|Range: lines=1-2"
	"range-head|/assets/ten.bin|-I|-H|Range: bytes=2-4"
	"range-ifrange|/assets/ten.bin|-H|Range: bytes=0-1|-H|If-Range: $lm"
	"range-ifrange-old|/assets/ten.bin|-H|Range: bytes=0-1|-H|If-Range: Thu, 01 Jan 1970 00:00:01 GMT"
	"range-gz|/assets/app-AbC123.js|-H|Accept-Encoding: gzip|-H|Range: bytes=0-9"
	"range-multi|/assets/ten.bin|-H|Range: bytes=0-1,3-4"
	"range-multi-order|/assets/ten.bin|-H|Range: bytes=3-4,0-0"
	"range-multi-head|/assets/ten.bin|-I|-H|Range: bytes=0-1,3-4"
	"range-multi-js|/assets/app-AbC123.js|-H|Range: bytes=0-6,8-14"
	"range-multi-sum|/assets/ten.bin|-H|Range: bytes=0-8,1-9"
	"range-multi-miss|/assets/ten.bin|-H|Range: bytes=2-3,50-60"
	"range-multi-none|/assets/ten.bin|-H|Range: bytes=20-30,40-"
	"range-multi-gz|/assets/app-AbC123.js|-H|Accept-Encoding: gzip|-H|Range: bytes=0-9,20-29"
	"ims-same|/assets/ten.bin|-H|If-Modified-Since: $lm"
	"ims-old|/assets/ten.bin|-H|If-Modified-Since: Thu, 01 Jan 1970 00:00:01 GMT"
	"ims-index|/|-H|If-Modified-Since: $lm"
	"ius-old|/assets/ten.bin|-H|If-Unmodified-Since: Thu, 01 Jan 1970 00:00:01 GMT"
	"inm|/assets/ten.bin|-H|If-None-Match: \"x\""
)

# Differences that are known and listed in the summary, not failures:
#   pending: none now. The relay is served: the relay-* cases compare the
#     refusals and a real upgrade (the 101 head; curl is stopped after 1 s).
#     The frames after the upgrade, with ping, idle and stream-kind timeouts,
#     are covered by core/neo-server/tests/relay.rs.
#   type_exempt: none now. A gzipped .txt or .map has the file's type in both
#     (Go's handler.go sets it before compressing; it used to sniff the gzip
#     and say application/x-gzip).
pending=" "
type_exempt=" "
pass=0; fail=0; failed=""; waiting=""
for c in "${cases[@]}"; do
	IFS='|' read -r -a parts <<<"$c"
	name="${parts[0]}"; path="${parts[1]}"; args=("${parts[@]:2}")
	drop='^$^'
	case "$type_exempt" in *" $name "*) drop='^content-type:' ;; esac
	# After a 101 the bytes are WebSocket frames, not an HTTP body: compare
	# the head only.
	tail='cat'
	[ "$name" != relay-upgrade ] || tail='sed /^---.body/q'
	ask ref "$path" "${args[@]}" 2>&1 | norm | info_len "$path" | grep -v "$drop" | $tail >"$work/ref.out"
	ask cand "$path" "${args[@]}" 2>&1 | norm | info_len "$path" | grep -v "$drop" | $tail >"$work/cand.out"
	if cmp -s "$work/ref.out" "$work/cand.out"; then
		printf 'PASS  %s\n' "$name"; pass=$((pass + 1))
		[ "${PARITY_SHOW:-0}" != 1 ] || sed 's/^/        /' "$work/ref.out"
	elif [[ "$pending" == *" $name "* ]]; then
		printf 'PENDING  %s (known difference)\n' "$name"; waiting="$waiting $name"
	else
		printf 'FAIL  %s\n' "$name"; fail=$((fail + 1)); failed="$failed $name"
		diff -u --label reference --label candidate "$work/ref.out" "$work/cand.out" | sed 's/^/        /' | head -40
	fi
done
echo
echo "web-parity: $pass passed, $fail differ, $(echo $waiting | wc -w | tr -d ' ') pending (reference $ref, candidate $cand)"
[ "$type_exempt" = " " ] || echo "web-parity: Content-Type not compared:$type_exempt"
echo "web-parity: normalised, not equal: /api/v1/info certNotAfter and certHashes values, its Content-Length, the Alt-Svc port, the multipart boundary (each server's own certificate, port and random boundary); a gzip body is compared decompressed"
[ "$fail" -eq 0 ] || { echo "web-parity: differ:$failed"; exit 1; }
exit 0
