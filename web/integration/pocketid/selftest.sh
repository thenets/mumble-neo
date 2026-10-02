#!/usr/bin/env bash
# Prove the Pocket ID harness works on its own: a real Pocket ID in docker, a real
# browser, and a throwaway relying party running the authorization-code + PKCE
# flow. No gateway involved -- see selftest.mjs for what is asserted and why.
#
# The image is pulled once (~10s); after that a run takes ~10s.
#
# Exit codes:
#   0  everything passed
#   1  a check failed, or something went wrong
#   2  nothing to test with -- no docker, or no Playwright/chromium
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"

command -v node >/dev/null || { echo "error: node is not on PATH" >&2; exit 1; }
if ! command -v docker >/dev/null; then
	echo "SKIP: docker is not installed"
	exit 2
fi
if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
	echo "SKIP: docker is not usable by this user (is the daemon running? are you in the docker group?)"
	exit 2
fi
[ -d "$root/web/node_modules/playwright" ] ||
	{ echo "SKIP: web/node_modules is not installed; run: cd web && npm install"; exit 2; }

# Every container this run starts carries this label value, so even a node
# process killed with SIGKILL leaves nothing behind once this trap runs.
export MN_POCKETID_RUN_ID="selftest-$$"
cleanup() {
	ids="$(docker ps -aq --filter "label=mumble-neo.pocketid=$MN_POCKETID_RUN_ID" 2>/dev/null)"
	[ -n "$ids" ] && docker rm -f $ids >/dev/null 2>&1
	true
}
trap cleanup EXIT INT TERM

cd "$root/web"
node integration/pocketid/selftest.mjs "$@"
