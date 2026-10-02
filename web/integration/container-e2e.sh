#!/usr/bin/env bash
# Prove WebRTC media reaches a gateway that runs in a container on a Docker
# bridge network, through published ports only.
#
# In a bridge network the gateway's own addresses are the container's private
# ones (172.x / 192.168.x from Docker's pool), and those are what its ICE host
# candidates carry. A browser on another machine cannot reach them, so ICE fails
# even with the UDP port(s) published. -ice-public-ip fixes that by advertising
# the host's address instead.
#
# Reproducing it needs a browser that, like a remote one, can reach the host's
# published ports but not the container's private address. A browser on this
# host does not qualify on Linux: the host sits on every bridge and routes to
# container addresses directly, so the broken setup works from here and only
# fails for everyone else. So the browser runs in its own container on a second
# bridge network. Docker isolates bridge networks from each other, which leaves
# that browser exactly one way in: <host address>:<published port>, just like a
# browser across the LAN.
#
#   gateway  container on network mn-ice-<run>-gw, -p HTTP and the ICE port(s)
#   murmur   on the host, bound to network gw's gateway address
#   browsers container on network mn-ice-<run>-client, two Chromiums driven by
#            voice-e2e.mjs against https://<host address>:<published HTTP port>
#
# Scenarios (all by default; pick with --scenarios "a b"):
#   red-range    ICE port range published 1:1, no -ice-public-ip   -> must FAIL
#   green-range  the same with -ice-public-ip <host address>       -> must pass
#   green-mux    one UDP port (-ice-udp-port) + -ice-public-ip     -> must pass
#   host-range   red-range's gateway, browsers on this host        -> must pass
#                (the host reaches the private address directly, which is
#                why the bug hides from a local smoke test)
#
# The gateway image is IMAGE (quay.io/dednets/mumble-neo:dev, built
# with `make image` if missing) with the binary built from this checkout mounted
# over its own, so the run tests this source with the image's real environment
# defaults. E2E_CONTAINER_IMAGE_BINARY=1 tests the image's own binary instead.
#
# Exit codes:
#   0  every scenario behaved as expected
#   1  a scenario did not, or something went wrong
#   2  nothing to test with -- no docker, no mumble-server, no built frontend
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

scenarios="red-range green-range green-mux host-range"
while [ $# -gt 0 ]; do
	case "$1" in
	--scenarios) scenarios="$2"; shift 2 ;;
	-h | --help) sed -n '2,40p' "$0"; exit 0 ;;
	*) die "unknown argument $1" ;;
	esac
done

# ---------------------------------------------------------------- prerequisites
command -v docker >/dev/null || { echo "SKIP: docker is not on PATH"; exit 2; }
docker info >/dev/null 2>&1 || { echo "SKIP: the docker daemon is not answering"; exit 2; }
command -v mumble-server >/dev/null || { echo "SKIP: mumble-server is not installed"; exit 2; }
command -v node >/dev/null || die "node is not on PATH"
[ -d "$root/web/node_modules/playwright" ] ||
	{ echo "SKIP: web/node_modules is not installed; run: cd web && npm install"; exit 2; }
[ -f "$root/gateway/web/dist/index.html" ] ||
	{ echo "SKIP: the frontend is not built into gateway/web/dist; run: make gateway"; exit 2; }

image="${IMAGE:-quay.io/dednets/mumble-neo}:dev"
if ! docker image inspect "$image" >/dev/null 2>&1; then
	log "building $image (make image)"
	make -C "$root" image >/dev/null || die "could not build $image"
fi

pw_version="$(node -p "require('$root/web/node_modules/playwright/package.json').version" 2>/dev/null)"
[ -n "$pw_version" ] || pw_version=1.63.0
browser_image="mn-speaker-e2e:$pw_version"
log "browser image $browser_image (built if missing)"
docker build -q -f "$here/speaker.Dockerfile" -t "$browser_image" "$here" >/dev/null ||
	die "could not build $browser_image"

# --------------------------------------------------------------------- the run
run="mn-ice-$$-$(date +%s | tail -c 5)"
workdir="$(mktemp -d "${TMPDIR:-/tmp}/mn-ice.XXXXXX")"
net_gw="$run-gw"
net_client="$run-client"
gateway_ctr="$run-gateway"
mumble_pid=""

cleanup() {
	# -v: the image declares VOLUME /data, which would otherwise outlive the run.
	docker rm -f -v "$gateway_ctr" "$run-browsers" >/dev/null 2>&1
	docker network rm "$net_gw" "$net_client" >/dev/null 2>&1
	[ -n "$mumble_pid" ] && kill "$mumble_pid" 2>/dev/null
	wait 2>/dev/null
	rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

free_port() { # $1 = tcp or udp
	python3 - "$1" <<'EOF'
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM if sys.argv[1] == "tcp" else socket.SOCK_DGRAM)
s.bind(("0.0.0.0", 0))
print(s.getsockname()[1])
s.close()
EOF
}

# A run of n consecutive free UDP ports, for a range published 1:1.
free_udp_range() {
	python3 - "$1" <<'EOF'
import random, socket, sys
n = int(sys.argv[1])
for _ in range(200):
    base = random.randint(30000, 60000 - n)
    socks = []
    try:
        for p in range(base, base + n):
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.bind(("0.0.0.0", p))
            socks.append(s)
    except OSError:
        continue
    finally:
        for s in socks:
            s.close()
    print(base)
    break
EOF
}

if [ "${E2E_CONTAINER_IMAGE_BINARY:-0}" != 1 ]; then
	log "building a static gateway from this checkout"
	(cd "$root/gateway" && CGO_ENABLED=0 go build -trimpath -o "$workdir/mumble-neo-gateway" ./cmd/gateway) ||
		die "go build failed"
	chmod 755 "$workdir/mumble-neo-gateway"
fi

docker network create "$net_gw" >/dev/null || die "could not create network $net_gw"
docker network create "$net_client" >/dev/null || die "could not create network $net_client"
gw_host_ip="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$net_gw")"
# The address a remote browser would use: this host's own, on its default route.
host_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')"
[ -n "$host_ip" ] || host_ip="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$net_client")"
log "run $run: host address $host_ip, gateway network $net_gw ($gw_host_ip)"

# ----------------------------------------------------------------------- murmur
# On the host, bound to the gateway network's host-side address so only that
# network (and this host) can reach it.
mumble_port="$(free_port tcp)"
mkdir -p "$workdir/murmur"
cat > "$workdir/murmur/murmur.ini" <<EOF
logfile=
dbDriver=QSQLITE
database=$workdir/murmur/mumble.sqlite
port=$mumble_port
host=$gw_host_ip
users=100
serverpassword=
opusthreshold=0
autobanAttempts=0
autobanTimeframe=0
logLevel=warning
EOF
log "murmur on $gw_host_ip:$mumble_port"
mumble-server -ini "$workdir/murmur/murmur.ini" -fg >"$workdir/murmur.log" 2>&1 &
mumble_pid=$!
for _ in $(seq 1 100); do
	grep -q "Generating new server certificate" "$workdir/murmur.log" 2>/dev/null &&
		grep -q "Server listening on" "$workdir/murmur.log" 2>/dev/null && break
	sleep 0.2
done
grep -q "Server listening on" "$workdir/murmur.log" || { cat "$workdir/murmur.log"; die "murmur did not start"; }

# ---------------------------------------------------------------------- gateway
# start_gateway <extra docker args...> -- <extra gateway env as K=V...>
start_gateway() {
	local docker_args=() env_args=()
	while [ $# -gt 0 ] && [ "$1" != -- ]; do docker_args+=("$1"); shift; done
	[ "${1:-}" = -- ] && shift
	for kv in "$@"; do env_args+=(-e "$kv"); done
	local bin_mount=()
	[ -f "$workdir/mumble-neo-gateway" ] &&
		bin_mount=(-v "$workdir/mumble-neo-gateway:/usr/local/bin/mumble-neo-gateway:ro")

	docker rm -f -v "$gateway_ctr" >/dev/null 2>&1
	http_port="$(free_port tcp)"
	docker run -d --name "$gateway_ctr" --network "$net_gw" \
		-p "$http_port:8080/tcp" "${docker_args[@]}" "${bin_mount[@]}" \
		-e "MUMBLE_NEO_MUMBLE=$gw_host_ip:$mumble_port" \
		-e MUMBLE_NEO_TLS_DIR=/data/tls \
		-e MUMBLE_NEO_LOG_LEVEL=info \
		"${env_args[@]}" "$image" >/dev/null || return 1
	for _ in $(seq 1 100); do
		curl -kfsS "https://127.0.0.1:$http_port/healthz" >/dev/null 2>&1 && return 0
		sleep 0.2
	done
	docker logs "$gateway_ctr" 2>&1 | tail -30
	return 1
}

# ---------------------------------------------------------------------- browsers
# remote_browsers <url>: two Chromiums in a container on the client network.
remote_browsers() {
	docker rm -f "$run-browsers" >/dev/null 2>&1
	docker run --rm --name "$run-browsers" --network "$net_client" \
		--user "$(id -u):$(id -g)" -e HOME=/tmp \
		-v "$root/web:/web:ro" -w /web \
		"$browser_image" \
		node /web/integration/voice-e2e.mjs --url "$1" \
		--timeout "${E2E_TIMEOUT:-45000}" --settle "${E2E_SETTLE:-15000}"
}

host_browsers() {
	(cd "$root/web" && node integration/voice-e2e.mjs --url "$1" \
		--timeout "${E2E_TIMEOUT:-45000}" --settle "${E2E_SETTLE:-15000}")
}

# ---------------------------------------------------------------------- scenarios
failures=()
results=()

# expect <scenario> <pass|fail> <browser status>: a scenario's verdict comes
# from the browsers and from the gateway's own log, so a red run is known to be
# red for the right reason (ICE never connected) rather than for any reason.
expect() {
	local name="$1" want="$2" status="$3" connected got
	connected="$(docker logs "$gateway_ctr" 2>&1 | grep -c 'webrtc connected')"
	if [ "$status" = 0 ] && [ "$connected" -gt 0 ]; then
		got=pass
	elif [ "$status" = 1 ] && [ "$connected" = 0 ]; then
		got=fail # the browsers ran and heard nothing, and ICE never connected
	else
		got="unexpected(status=$status,ice=$connected)"
	fi
	echo "--- $name: browsers exited $status, gateway logged $connected ICE connection(s): $got, want $want"
	results+=("$name=$got")
	if [ "$got" != "$want" ]; then
		failures+=("$name")
		echo "--- gateway log ($name) ---"
		docker logs "$gateway_ctr" 2>&1 | tail -40
	fi
}

for scenario in $scenarios; do
	log "scenario $scenario"
	case "$scenario" in
	red-range | green-range)
		# An empty MUMBLE_NEO_ICE_UDP_PORT unsets the image's single-port
		# default, so the range really is what carries the media.
		base="$(free_udp_range 11)"
		top=$((base + 10))
		public=()
		[ "$scenario" = green-range ] && public=("MUMBLE_NEO_ICE_PUBLIC_IP=$host_ip")
		start_gateway -p "$base-$top:$base-$top/udp" -- \
			MUMBLE_NEO_ICE_UDP_PORT= "MUMBLE_NEO_ICE_PORT_MIN=$base" "MUMBLE_NEO_ICE_PORT_MAX=$top" "${public[@]}" ||
			die "gateway did not start"
		if [ "$scenario" = red-range ]; then
			E2E_TIMEOUT=20000 E2E_SETTLE=8000 remote_browsers "https://$host_ip:$http_port"
			expect "$scenario" fail $?
		else
			remote_browsers "https://$host_ip:$http_port"
			expect "$scenario" pass $?
		fi
		;;
	green-mux)
		udp="$(free_port udp)"
		start_gateway -p "$udp:$udp/udp" -- \
			"MUMBLE_NEO_ICE_UDP_PORT=$udp" "MUMBLE_NEO_ICE_PUBLIC_IP=$host_ip" ||
			die "gateway did not start"
		remote_browsers "https://$host_ip:$http_port"
		expect "$scenario" pass $?
		;;
	host-range)
		# The red-range gateway, seen from this host: it works, because the host
		# routes to the container's private address. That is why the bug survives
		# a local smoke test, and why the scenarios above use a remote browser.
		base="$(free_udp_range 11)"
		top=$((base + 10))
		start_gateway -p "$base-$top:$base-$top/udp" -- \
			MUMBLE_NEO_ICE_UDP_PORT= "MUMBLE_NEO_ICE_PORT_MIN=$base" "MUMBLE_NEO_ICE_PORT_MAX=$top" ||
			die "gateway did not start"
		host_browsers "https://127.0.0.1:$http_port"
		expect "$scenario" pass $?
		;;
	*) die "unknown scenario $scenario" ;;
	esac
done

echo ""
log "results: ${results[*]}"
if [ "${#failures[@]}" -gt 0 ]; then
	echo "FAIL: ${failures[*]}"
	exit 1
fi
echo "PASS"
