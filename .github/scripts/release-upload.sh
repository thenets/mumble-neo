#!/usr/bin/env bash
# Attach files to a GitHub release without ever replacing a published asset.
#
#   .github/scripts/release-upload.sh <tag> <file>...
#
# A file with no asset of its name is uploaded. One whose asset already has
# the same sha256 is skipped. One whose asset differs is left alone, and the
# script fails after uploading the rest: dist.thenets.org signs the release
# files it lists and may serve them from here (dist.toml [github_release]),
# so a replaced asset would fail every updater's check. A rebuilt file is a
# new tag.
#
# Needs gh with GH_TOKEN and GH_REPO set (the release jobs set both).
set -euo pipefail

tag=${1:?usage: release-upload.sh <tag> <file>...}
shift
[ "$#" -gt 0 ] || { echo "release-upload.sh: no files" >&2; exit 2; }

# name<TAB>digest of each asset already on the release ("" when GitHub has
# no digest for it, as for assets from before it recorded them).
assets=$(gh api "repos/$GH_REPO/releases/tags/$tag" --jq '.assets[] | [.name, (.digest // "")] | @tsv')

published_sha() { # name -> the asset's sha256, or nothing if there is no asset
  local name=$1 line digest
  line=$(printf '%s\n' "$assets" | awk -F '\t' -v n="$name" '$1 == n' | head -n 1)
  [ -n "$line" ] || return 0
  digest=${line#*$'\t'}
  if [ "${digest%%:*}" = sha256 ]; then
    printf '%s\n' "${digest#sha256:}"
  else
    gh release download "$tag" --pattern "$name" --output - | sha256sum | cut -d' ' -f1
  fi
}

todo=()
differ=()
for f in "$@"; do
  name=$(basename -- "$f")
  have=$(published_sha "$name")
  if [ -z "$have" ]; then
    todo+=("$f")
    continue
  fi
  mine=$(sha256sum -- "$f" | cut -d' ' -f1)
  if [ "$have" = "$mine" ]; then
    echo "$name: already on $tag with the same bytes, skipped"
  else
    echo "::error title=Release asset differs::$name is already on $tag with other bytes (sha256 $have, this build $mine); it was kept, not replaced"
    differ+=("$name")
  fi
done

if [ "${#todo[@]}" -gt 0 ]; then
  gh release upload "$tag" "${todo[@]}"
  printf 'uploaded %s\n' "${todo[@]##*/}"
fi

if [ "${#differ[@]}" -gt 0 ]; then
  echo "Published assets are never replaced: ${differ[*]} kept as they were. A rebuilt file is a new tag: dist.thenets.org may already list the published bytes, and a replaced asset would then fail every updater's check." >&2
  exit 1
fi
