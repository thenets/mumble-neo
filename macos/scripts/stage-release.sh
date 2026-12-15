#!/usr/bin/env bash
# Stage dist's generated documents in a local mirror, then sign the appcasts.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
action="${1:-}"
case "$action" in
	publish|promote|regen) shift ;;
	*) echo 'usage: stage-release.sh publish|promote|regen [dist arguments]' >&2; exit 2 ;;
esac

dry_run=false
for arg in "$@"; do
	case "$arg" in
		--dry-run|-dry-run) dry_run=true ;;
		--dry-run=*|-dry-run=*) echo 'Use --dry-run without a value.' >&2; exit 2 ;;
		--remote|--remote=*|-remote|-remote=*) echo 'Set DIST_STAGE_DIR to a local staging directory.' >&2; exit 2 ;;
		--key|--key=*|-key|-key=*) echo 'Set DIST_SIGNING_KEY to the release signing key file.' >&2; exit 2 ;;
	esac
done

if "$dry_run" && [[ -z "${DIST_STAGE_DIR:-}" ]]; then
	exec "${DIST:-dist}" "$action" --dry-run "$@"
fi

if [[ -z "${DIST_STAGE_DIR:-}" || ! -d "$DIST_STAGE_DIR" ]]; then
	echo 'Set DIST_STAGE_DIR to an existing local mirror of the release site. See docs/release.md.' >&2
	exit 2
fi
stage="$(cd "$DIST_STAGE_DIR" && pwd -P)"
if "$dry_run"; then
	exec "${DIST:-dist}" "$action" --remote "$stage" --dry-run "$@"
fi
key="${DIST_SIGNING_KEY:-$HOME/.config/dist/signing.key}"
"${DIST:-dist}" "$action" --remote "$stage" --key "$key" "$@"

appcasts=()
for channel in stable beta; do
	appcast="$stage/mumble-neo/$channel/appcast.xml"
	if [[ -f "$appcast" ]]; then
		appcasts+=("$appcast")
	fi
done
if [[ ${#appcasts[@]} -gt 0 ]]; then
	"$here/appcasts.swift" --sign "$key" "${appcasts[@]}"
fi
