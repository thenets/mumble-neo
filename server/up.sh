#!/usr/bin/env bash
# Start the mumble-neo development murmur server in the foreground.
#
#   server/up.sh            # run in foreground, Ctrl-C to stop
#   server/up.sh --tls      # also open a TLS listener on 64739 (Phase 1+ use)
#
# Everything it writes lands in server/data/, which is gitignored.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

MURMUR="${MURMUR:-mumble-server}"
PORT="${MUMBLE_PORT:-64738}"

if ! command -v "$MURMUR" >/dev/null 2>&1; then
	echo "error: '$MURMUR' not found in PATH." >&2
	echo "  Debian/Ubuntu: sudo apt-get install -y mumble-server" >&2
	exit 1
fi

mkdir -p data

# murmur self-signs its own certificate into the SQLite database on first boot
# and does not read cert/key paths from the ini, so there is nothing to generate
# here. Our gateway skips verification for that hop.

# Refuse to start twice on the same port; a silently-failing second server is a
# confusing way to spend an afternoon.
if command -v ss >/dev/null 2>&1 && ss -lntup 2>/dev/null | grep -q ":$PORT\b"; then
	echo "error: something is already listening on port $PORT." >&2
	echo "  check: ss -lntup | grep $PORT" >&2
	echo "  if it is the packaged service: sudo systemctl disable --now mumble-server" >&2
	exit 1
fi

cat <<EOF
==> murmur ($($MURMUR --version 2>&1 | head -1))
==> listening on 0.0.0.0:$PORT (TCP control + UDP voice)
==> guest access: any username, no password
==> logs: below. Ctrl-C to stop.
EOF

exec "$MURMUR" -ini murmur.ini -fg