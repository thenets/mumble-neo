#!/usr/bin/env bash
# sync.sh <worktree> <lane> [--dirty]
#
# Copies a worktree's committed tree (git archive HEAD) into C:\neo\<lane> in
# the VM, through tar over SSH. With --dirty, the uncommitted changes go on
# top: modified and untracked files that are not ignored are copied, and files
# deleted since HEAD are removed.
#
# It overlays: files deleted by earlier commits stay in the VM, and build output
# (bin/, obj/) is kept, so incremental builds stay incremental. To start over:
#   windows/vm/ssh.sh 'Remove-Item -Recurse -Force C:\neo\<lane>'
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -ge 2 ] || winvm_die "usage: sync.sh <worktree> <lane> [--dirty]"
wt="$1" lane="$2" dirty="${3:-}"
case "$lane" in *[!A-Za-z0-9._-]* | "") winvm_die "lane must be [A-Za-z0-9._-]+" ;; esac
git -C "$wt" rev-parse --git-dir >/dev/null 2>&1 || winvm_die "$wt is not a git worktree"

ip="$(winvm_ip)" || winvm_die "no DHCP lease: is the VM running?"
dest="C:\\neo\\$lane"
# cmd, not PowerShell, sits between sshd and tar: tar reads the raw stream.
# (Not "if not exist D mkdir D && tar": cmd puts the && chain inside the if.)
untar="cmd /c \"(if not exist $dest mkdir $dest) & tar -x -f - -C $dest\""

git -C "$wt" archive --format=tar HEAD | ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
echo "synced $(git -C "$wt" rev-parse --short HEAD) of $wt to $dest"

# windows/native/win-* (libneo.dll, opus.dll from windows/scripts/native.sh) is
# gitignored build output the app build copies next to the exe: send it too.
natives=()
for d in "$wt"/windows/native/win-*; do [ -d "$d" ] && natives+=("windows/native/${d##*/}"); done
if [ ${#natives[@]} -gt 0 ]; then
	(cd "$wt" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - "${natives[@]}") |
		ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
	echo "  plus ${natives[*]}"
fi

if [ "$dirty" = --dirty ]; then
	list="$(mktemp "${TMPDIR:-/tmp}/neo-sync.XXXXXX")"
	trap 'rm -f "$list"' EXIT
	(cd "$wt" && git ls-files -z -m -o --exclude-standard | while IFS= read -r -d '' f; do
		[ -f "$f" ] && printf '%s\0' "$f"
	done) > "$list"
	if [ -s "$list" ]; then
		n="$(tr -cd '\0' < "$list" | wc -c | tr -d ' ')"
		(cd "$wt" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --null -T "$list" -cf -) |
			ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
		echo "  plus $n uncommitted file(s)"
	fi
	# Files deleted since HEAD (staged or not) would otherwise come back from
	# the archive: remove them in the VM.
	gone="$(cd "$wt" && git diff --name-only --diff-filter=D HEAD)"
	if [ -n "$gone" ]; then
		ps="" n=0
		while IFS= read -r f; do
			ps="$ps Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath '$dest\\${f//\//\\}';"
			n=$((n + 1))
		done <<< "$gone"
		"$NEO_WINVM_DIR/ssh.sh" "$ps exit 0"
		echo "  minus $n deleted file(s)"
	fi
fi
