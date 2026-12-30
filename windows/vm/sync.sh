#!/usr/bin/env bash
# sync.sh <worktree> <lane> [--dirty]
#
# Copies the Windows app and its build inputs into C:\neo\<lane> in the VM,
# through git archive and tar over SSH. With --dirty, the uncommitted changes go on
# top: modified and untracked files that are not ignored are copied, and files
# deleted since HEAD are removed.
#
# It overlays, then prunes windows/ and dotnet/ (the shared .NET projects the
# app builds from) of files git no longer has; build output (bin/, obj/) is
# kept, so incremental builds stay incremental. To start over:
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
inputs=(windows dotnet proto design/icons licenses global.json)

git -C "$wt" archive --format=tar HEAD -- "${inputs[@]}" | ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
echo "synced $(git -C "$wt" rev-parse --short HEAD) of $wt to $dest"

# dotnet/native/win-* (libneo.dll, opus.dll, neovpx.dll from dotnet/scripts/native.sh) is
# gitignored build output the app build copies next to the exe: send it too.
natives=()
for d in "$wt"/dotnet/native/win-*; do [ -d "$d" ] && natives+=("dotnet/native/${d##*/}"); done
if [ ${#natives[@]} -gt 0 ]; then
	(cd "$wt" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - "${natives[@]}") |
		ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
	echo "  plus ${natives[*]}"
fi

if [ "$dirty" = --dirty ]; then
	list="$(mktemp "${TMPDIR:-/tmp}/neo-sync.XXXXXX")"
	trap 'rm -f "$list"' EXIT
	(cd "$wt" && git ls-files -z -m -o --exclude-standard -- "${inputs[@]}" | while IFS= read -r -d '' f; do
		[ -f "$f" ] && printf '%s\0' "$f"
	done) > "$list"
	if [ -s "$list" ]; then
		n="$(tr -cd '\0' < "$list" | wc -c | tr -d ' ')"
		(cd "$wt" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --null -T "$list" -cf -) |
			ssh "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip" "$untar"
		echo "  plus $n uncommitted file(s)"
	fi
fi

# Prune windows/ and dotnet/: a file that git no longer has (deleted or moved
# by any commit, or deleted in the working tree with --dirty) would otherwise
# linger in the VM and break the build (a moved .cs is a duplicate type, an
# old .xaml fights its code-built replacement, a project moved to dotnet/
# leaves its old copy under windows/src). Build output and the ignored native
# DLLs, publish folders and evidence are left alone.
want="$(mktemp "${TMPDIR:-/tmp}/neo-sync-want.XXXXXX")"
have="$(mktemp "${TMPDIR:-/tmp}/neo-sync-have.XXXXXX")"
trap 'rm -f "$want" "$have" "${list:-}"' EXIT
if [ "$dirty" = --dirty ]; then
	(cd "$wt" && git ls-files -c -o --exclude-standard -- windows dotnet | while IFS= read -r f; do [ -f "$f" ] && echo "$f"; done) | LC_ALL=C sort -u > "$want"
else
	git -C "$wt" ls-tree -r --name-only HEAD -- windows dotnet | LC_ALL=C sort -u > "$want"
fi
"$NEO_WINVM_DIR/ssh.sh" "\$root = '$dest'; foreach (\$d in 'windows', 'dotnet') { if (Test-Path \"\$root\\\$d\") { Get-ChildItem -LiteralPath \"\$root\\\$d\" -Recurse -File -Force | ForEach-Object { \$_.FullName.Substring(\$root.Length + 1).Replace('\\', '/') } | Where-Object { \$_ -notmatch '(^|/)(bin|obj|\\.vs|publish|dist|native|\\.evidence|evidence|cache)/' } } }; exit 0" |
	tr -d '\r' | LC_ALL=C sort -u > "$have"
extra="$(LC_ALL=C comm -13 "$want" "$have")"
if [ -n "$extra" ]; then
	ps="" n=0
	while IFS= read -r f; do
		ps="$ps Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath '$dest\\${f//\//\\}';"
		n=$((n + 1))
	done <<< "$extra"
	"$NEO_WINVM_DIR/ssh.sh" "$ps exit 0"
	echo "  minus $n file(s) git no longer has: $(echo "$extra" | head -5 | tr '\n' ' ')"
fi
