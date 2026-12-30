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
#
# Exit 1 when a case differs. What differs per server by nature (each one's
# certificates, UDP port and multipart boundary, and the backend) is normalised and listed at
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
	"relay-upgrade|/neo/v1/ws|-H|Connection: Upgrade|-H|Upgrade: websocket|-H|Sec-WebSocket-Version: 13|-H|Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==|-H|Sec-WebSocket-Protocol: neo.v1"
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

printf 'web-parity: reference %s, candidate %s\n' "$ref" "$cand"
python3 "$here/http_wire.py" "$web" "$(cat "$work/ref.port")" "$(cat "$work/cand.port")" "${cases[@]}"
