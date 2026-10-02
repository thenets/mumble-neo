#!/usr/bin/env bash
# Rebuild and restart the dev gateway, then wait for it to answer.
#
# Lives outside web/ because it drives both halves: the Vite build, the copy
# into gateway/web/dist for go:embed, the Go build, and the restart. -dev serves
# the frontend from ../web/dist relative to the gateway directory, so the gateway
# must be started from inside gateway/ or the root URL 404s.
set -euo pipefail

export PATH="/usr/local/go/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${MUMBLE_GATEWAY_BIN:-/tmp/opencode/gateway}"

echo "==> web"
(cd "$ROOT/web" && npm run build)

echo "==> sync to gateway/web/dist"
rm -rf "$ROOT/gateway/web/dist"
cp -r "$ROOT/web/dist" "$ROOT/gateway/web/dist"

echo "==> gateway"
(cd "$ROOT/gateway" && go build -o "$BIN" ./cmd/gateway)

pkill -f "$BIN" 2>/dev/null || true
sleep 2

(cd "$ROOT/gateway" && setsid "$BIN" \
  -listen 0.0.0.0:8080 \
  -tls-dir ../server/data \
  -allow-any-origin \
  -dev > /tmp/opencode/gateway.log 2>&1 < /dev/null &)

for i in $(seq 1 25); do
  sleep 2
  if curl -sk -m 3 https://127.0.0.1:8080/healthz > /dev/null 2>&1; then
    echo "==> up (after ${i} probes): https://127.0.0.1:8080"
    exit 0
  fi
done

echo "gateway did not come up; tail of /tmp/opencode/gateway.log:" >&2
tail -20 /tmp/opencode/gateway.log >&2
exit 1
