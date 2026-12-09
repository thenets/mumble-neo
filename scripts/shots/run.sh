#!/usr/bin/env bash
# Product screenshots, one platform after another (docs/screenshots.md):
#
#   scripts/shots/run.sh docker [macos windows linux android]
#
# Each platform is a script next to this one, scripts/shots/<platform>.mjs
# or scripts/shots/<platform>.sh, that writes docs/shots/<platform>/
# {call,chat,settings}.png. Adding a platform means dropping its script in;
# a platform with no script fails here, before anything runs.
#
# docker is the web client the server serves (web.mjs). Extra arguments after
# `--` go to every platform script (e.g. -- --scene-url http://127.0.0.1:18474/).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Platform -> script, where the name differs.
script_for() {
	case "$1" in
	docker) echo "$here/web.mjs" ;;
	*)
		if [ -f "$here/$1.mjs" ]; then echo "$here/$1.mjs"
		elif [ -f "$here/$1.sh" ]; then echo "$here/$1.sh"
		fi ;;
	esac
}

platforms=()
extra=()
while [ $# -gt 0 ]; do
	case "$1" in
	--) shift; extra=("$@"); break ;;
	scene | run | lib) echo "error: '$1' is not a platform" >&2; exit 2 ;;
	*) platforms+=("$1"); shift ;;
	esac
done
if [ ${#platforms[@]} -eq 0 ]; then
	echo "usage: $0 <platform>... [-- args for the platform scripts]" >&2
	echo "platforms: docker$(for f in "$here"/*.mjs "$here"/*.sh; do b="$(basename "$f")"; b="${b%.*}"; case "$b" in scene | web | run) ;; *) printf ' %s' "$b" ;; esac; done)" >&2
	exit 2
fi

for p in "${platforms[@]}"; do
	s="$(script_for "$p")"
	[ -n "$s" ] || { echo "error: no capture script for platform '$p' (expected scripts/shots/$p.mjs or $p.sh)" >&2; exit 2; }
done

for p in "${platforms[@]}"; do
	s="$(script_for "$p")"
	echo "==> $p ($(basename "$s"))"
	case "$s" in
	*.mjs) node "$s" ${extra[@]+"${extra[@]}"} ;;
	*.sh) bash "$s" ${extra[@]+"${extra[@]}"} ;;
	esac
done
