#!/usr/bin/env bash
# sync.sh <worktree> <lane> [--dirty]
#
# Copies the Linux app and its build inputs into ~/neo/<lane> in the VM,
# through git archive and tar over SSH. With --dirty, the uncommitted changes go on
# top: modified and untracked files that are not ignored are copied, and files
# deleted since HEAD are removed.
#
# The gitignored native libraries in dotnet/native/linux-* (libneo.so,
# libopus.so from native.sh) go along when they exist.
#
# It overlays, then prunes linux/ and dotnet/ of files git no longer has;
# build output (bin/, obj/, ...) is kept, so incremental builds stay
# incremental. To start over:
#   linux/vm/ssh.sh 'rm -r ~/neo/<lane>'
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -ge 2 ] || linuxvm_die "usage: sync.sh <worktree> <lane> [--dirty]"
wt="$1" lane="$2" dirty="${3:-}"
case "$lane" in *[!A-Za-z0-9._-]* | "") linuxvm_die "lane must be [A-Za-z0-9._-]+" ;; esac
git -C "$wt" rev-parse --git-dir >/dev/null 2>&1 || linuxvm_die "$wt is not a git worktree"

ip="$(linuxvm_ip)" || linuxvm_die "no IP: is the VM running?"
target="$NEO_LINUXVM_USER@$ip"
dest="neo/$lane"   # relative to neo's home
untar="mkdir -p ~/$dest && tar -x -m -f - -C ~/$dest"
mactar() { COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata "$@"; }
inputs=(linux dotnet proto design/icons licenses global.json scripts/lib/safe-rm.sh)

git -C "$wt" archive --format=tar HEAD -- "${inputs[@]}" | ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "$untar"
echo "synced $(git -C "$wt" rev-parse --short HEAD) of $wt to ~/$dest"

natives=()
for d in "$wt"/dotnet/native/linux-*; do [ -d "$d" ] && natives+=("dotnet/native/${d##*/}"); done
if [ ${#natives[@]} -gt 0 ]; then
	(cd "$wt" && mactar -cf - "${natives[@]}") | ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "$untar"
	echo "  plus ${natives[*]}"
fi

list="" want="" have=""
trap 'rm -f ${list:+"$list"} ${want:+"$want"} ${have:+"$have"}' EXIT
if [ "$dirty" = --dirty ]; then
	list="$(mktemp "${TMPDIR:-/tmp}/neo-sync.XXXXXX")"
	(cd "$wt" && git ls-files -z -m -o --exclude-standard -- "${inputs[@]}" | while IFS= read -r -d '' f; do
		[ -f "$f" ] && printf '%s\0' "$f"
	done) > "$list"
	if [ -s "$list" ]; then
		n="$(tr -cd '\0' < "$list" | wc -c | tr -d ' ')"
		(cd "$wt" && mactar --null -T "$list" -cf -) | ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "$untar"
		echo "  plus $n uncommitted file(s)"
	fi
fi

# Prune linux/ and dotnet/: a file git no longer has (deleted or moved by a
# commit, or deleted in the working tree with --dirty) would otherwise linger
# in the VM and break the build (a moved .cs is a duplicate type). Build
# output, the ignored native libraries, packages and evidence are left alone.
dirs=(linux dotnet)
want="$(mktemp "${TMPDIR:-/tmp}/neo-sync-want.XXXXXX")"
have="$(mktemp "${TMPDIR:-/tmp}/neo-sync-have.XXXXXX")"
if [ "$dirty" = --dirty ]; then
	(cd "$wt" && git ls-files -c -o --exclude-standard -- "${dirs[@]}" | while IFS= read -r f; do [ -f "$f" ] && echo "$f"; done) | LC_ALL=C sort -u > "$want"
else
	git -C "$wt" ls-tree -r --name-only HEAD -- "${dirs[@]}" | LC_ALL=C sort -u > "$want"
fi
ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "cd ~/$dest && for d in ${dirs[*]}; do [ -d \$d ] && find \$d -type f; done; true" </dev/null |
	grep -Ev '(^|/)(bin|obj|publish|dist|native|build|\.flatpak-builder|repo|\.evidence|evidence|cache|node_modules)/' |
	LC_ALL=C sort -u > "$have" || true
extra="$(LC_ALL=C comm -13 "$want" "$have")"
if [ -n "$extra" ]; then
	n="$(printf '%s\n' "$extra" | wc -l | tr -d ' ')"
	printf '%s\n' "$extra" | tr '\n' '\0' |
		ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "cd ~/$dest && xargs -0 -r rm -f --"
	echo "  minus $n file(s) git no longer has: $(printf '%s\n' "$extra" | head -5 | tr '\n' ' ')"
fi
