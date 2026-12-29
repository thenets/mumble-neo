#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
root="$PWD"
. "$root/scripts/lib/neo-server-bin.sh"
neo_resolve_server_bin
neo_announce_server
run_test() (
    work="$(mktemp -d)"
    pid=""
    # shellcheck disable=SC2329 # Invoked by the subshell EXIT trap.
    cleanup() {
        if [[ -n "${pid:-}" ]]; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
        rm -rf "$work"
    }
    trap cleanup EXIT
    export NEO_TEST_SERVER
    NEO_TEST_SERVER="127.0.0.1:$(scripts/free-port.sh)"
    "$NEO_SERVER_BIN" -listen "$NEO_TEST_SERVER" -mumble-classic=false -data-dir "$work" >"$work/server.log" 2>&1 &
    pid=$!
    for _ in {1..100}; do
        kill -0 "$pid" || { echo 'server exited during startup' >&2; exit 1; }
        if curl -kfsS "https://$NEO_TEST_SERVER/healthz" >/dev/null 2>&1; then break; fi
        sleep .1
    done
    curl -kfsS "https://$NEO_TEST_SERVER/healthz" >/dev/null
    cd core
    cargo test --locked "$@" -- --ignored --nocapture --test-threads=1
)
# Isolate the connection burst limit as well as the roster.
run_test -p neo-client --test server
run_test -p neo-transport --test server
run_test -p neo-client --lib camera::tests::interop::
