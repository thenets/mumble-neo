#!/usr/bin/env bash
# Paired simulator handoff, server restart, encrypted browser voice and UI retry.
set -euo pipefail
cd "$(dirname "$0")/../.."
export WATCH_SIM="${WATCH_SIM:-mumble-neo-watch}"
watch="$(ios/scripts/watch-sim.sh)"
phone="$(IOS_SIM="$WATCH_SIM-phone" ios/scripts/sim.sh)"
if ! xcrun simctl list pairs -j | python3 -c '
import json, sys
sys.exit(not any(p["watch"]["udid"] == sys.argv[1] and p["phone"]["udid"] == sys.argv[2]
                 for p in json.load(sys.stdin)["pairs"].values()))
' "$watch" "$phone"; then
    xcrun simctl pair "$watch" "$phone"
fi
xcrun simctl bootstatus "$phone" -b >/dev/null
xcrun simctl bootstatus "$watch" -b >/dev/null

products=ios/build/WatchDerivedData/Build/Products
bundle=org.thenets.mumbleneo.ios
watch_bundle=$bundle.watchkitapp
xcrun simctl install "$phone" "$products/Debug-iphonesimulator/MumbleNeo.app"
xcrun simctl install "$watch" "$products/Debug-watchsimulator/MumbleNeoWatch.app"
work="$(mktemp -d)"
# shellcheck disable=SC2329 # EXIT trap
cleanup() {
    if [[ -n "${pid:-}" ]]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    fi
    rm -rf "$work"
}
trap cleanup EXIT
address="127.0.0.1:${WATCH_E2E_PORT:-$(scripts/free-port.sh)}"
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=localhost -days 1 \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>"$work/openssl.log"
pin="$(openssl x509 -in "$work/cert.pem" -outform der | shasum -a 256 | cut -d' ' -f1)"
test_password="$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"
start_server() {
    NEO_E2E_VOICE_TAP="$work/tap" server/bin/mumble-neo -listen "$address" -server-password "$test_password" -data-dir "$work/data" \
        -tls-cert "$work/cert.pem" -tls-key "$work/key.pem" >"$work/server.log" 2>&1 &
    pid=$!
    for _ in {1..50}; do
        kill -0 "$pid" || { echo 'Watch test server failed to start.' >&2; exit 1; }
        if curl -kfsS "https://$address/healthz" >/dev/null 2>&1; then break; fi
        sleep .2
    done
    curl -kfsS "https://$address/healthz" >/dev/null
}
# Let the server migrate the isolated database before seeding a second room.
start_server
kill "$pid"
wait "$pid" || true
pid=""
sqlite3 "$work/data/neo.db" "INSERT INTO channels(id,parent,name) VALUES (42,0,'Watch test');"
start_server
restarted=0
name="Watch-$(uuidgen | cut -c1-12)"
# Populate only the isolated test iPhone. The watch must receive both the
# address and the new self-signed leaf pin via WatchConnectivity.
xcrun simctl terminate "$phone" "$bundle" 2>/dev/null || true
write_data() {
    xcrun simctl spawn "$phone" defaults write "$bundle" "$1" -data "$(printf '%s' "$2" | xxd -p | tr -d '\n')"
}
write_data mumble-neo:settings "{\"version\":13,\"settings\":{\"displayName\":\"$name\",\"defaultAddress\":\"$address\"}}"
write_data mumble-neo:trusted-certificates "{\"$address\":\"$pin\"}"
result="$(xcrun simctl get_app_container "$watch" "$watch_bundle" data)/Documents/relay-result"
rm -f "$result"
SIMCTL_CHILD_NEO_WATCH_TEST="$name" SIMCTL_CHILD_NEO_WATCH_TEST_PASSWORD="$test_password" xcrun simctl launch --terminate-running-process "$watch" "$watch_bundle"
xcrun simctl launch "$phone" "$bundle"
for _ in {1..120}; do
    if [[ -s "$result" ]]; then
        case "$(cat "$result")" in
        connected)
            if [[ "$restarted" = 0 ]]; then
                echo "watch-e2e: joined the test channel and decoded authenticated voice, restarting server"
                kill "$pid"
                wait "$pid" || true
                restarted=1
                : > "$work/tap"
                start_server
                E2E_URL="https://$address/" E2E_VOICE_TAP="$work/tap" MUMBLE_PASSWORD="$test_password" \
                    node ios/scripts/watch-peer.mjs "$name" "$result"
            fi
            ;;
        ok)
            [[ "$restarted" = 1 ]] || exit 1
            echo "watch-e2e: rejoined the test channel and decoded browser voice"
            # Drive the real form against the same isolated, password-protected server.
            read -r -a version <<<"$(ios/scripts/version.sh)"
            TEST_RUNNER_NEO_WATCH_TEST_PASSWORD="$test_password" xcodebuild -quiet \
                -project ios/MumbleNeoCompanion.xcodeproj -configuration Debug \
                -derivedDataPath ios/build/WatchDerivedData \
                -clonedSourcePackagesDirPath "$PWD/ios/build/SourcePackages" -disableAutomaticPackageResolution \
                -scheme WatchJoin -destination "platform=watchOS Simulator,id=$watch" \
                -parallel-testing-enabled NO "${version[@]}" test
            echo "watch-e2e: verified password retry, channel selection, switching and leave"
            exit 0
            ;;
        *) cat "$result" >&2; exit 1 ;;
        esac
    fi
    sleep 1
done
echo "watch-e2e: timed out waiting for configuration, voice or reconnect" >&2
exit 1
