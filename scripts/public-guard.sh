#!/usr/bin/env bash
# The public guard: keeps what must not be published out of the tree and out
# of commits (the repository is public). Needs only bash, git, grep and awk.
#
#   scripts/public-guard.sh tree               tracked files of the working tree (make public-guard)
#   scripts/public-guard.sh staged             added lines of the staged diff (pre-commit hook)
#   scripts/public-guard.sh message FILE       one commit message (commit-msg hook)
#   scripts/public-guard.sh commits RANGE...   messages and added lines of the commits git log
#                                              RANGE... lists, e.g. origin/main..HEAD
#   scripts/public-guard.sh pushed OLD NEW [REMOTE]
#                                              commits OLD..NEW; when OLD is empty, all zeros or
#                                              unknown here: NEW not on REMOTE's branches, or
#                                              without REMOTE only NEW itself (pre-push hook, CI)
#   scripts/public-guard.sh strip-session FILE remove agent session trailer lines from a commit
#                                              message file in place (commit-msg hook)
#
# Exit status: 0 nothing found, 1 something found (each hit as where: rule:
# text, then one line per rule on how to fix it), 2 usage or git error.
#
# --- the rules ------------------------------------------------------------------
#
# Built in (the patterns are spelled so that this file does not match itself):
#   agent-session  agent session trailers and links: the Claude Code session
#                  trailer line, and claude.ai code/chat/share, chatgpt.com and
#                  chat.openai.com share/chat/codex, gemini share links
#   tracker-id     private tracker IDs, PREFIX-<digits> for each prefix in
#                  PUBLIC_GUARD_TRACKERS (default "TN"; space separated; empty
#                  turns the rule off)
#   tracker-url    links to a self-hosted tracker whose host starts with tasks.
#   home-path      absolute home directories: /Users/<name>, /home/<name>,
#                  C:\Users\<name>. Generic names pass: user, username, you,
#                  yourname, me, name, runner, tester, neo (the test VMs' user),
#                  u, ubuntu, admin, ci, build, builder, example, test, alice,
#                  bob, shared. A path after a variable ("$dir/home/x") is not one.
#   private-ip     RFC 1918 IPv4 addresses (10/8, 172.16/12, 192.168/16), except
#                  the neutral ones:
#                    192.168.1.x   the documentation example
#                    192.168.64.x  macOS vmnet NAT (Tart, UTM shared network)
#                    10.0.2.x      QEMU user networking, the Android emulator
#                    10.0.0.x      the generic example
#                  A dotted number inside a longer one (v10.4.0.0, 10.4.0.0p1)
#                  is not an address.
#   private-key    PEM private key blocks (BEGIN ... PRIVATE KEY with the dashes)
#
# Local (not tracked): every line of .public-guard.local at the top of the
# working tree, and in a linked worktree also at the top of the main checkout,
# that is not empty or a # comment is an extended regex (grep -E / awk) that
# is forbidden too: the place for real host names, a LAN prefix and private
# repository names. Case-sensitive. See .public-guard.local.example.
#
# Exceptions: .public-guard.allow (tracked), lines of
#   PATH-GLOB<TAB>REGEX
# A hit in a file whose path matches PATH-GLOB (shell pattern; * also matches
# /) passes when the text that matched (the address, the path, the ID) matches
# REGEX. Exceptions apply to file contents, never to commit messages.
set -uo pipefail
# Bytes, not characters: history holds binary and non-UTF-8 lines, and awk
# stops on those in a UTF-8 locale.
export LC_ALL=C

trackers="${PUBLIC_GUARD_TRACKERS-TN}"

die() { echo "public-guard: $*" >&2; exit 2; }
usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

top="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git working tree"
# shellcheck source=scripts/lib/safe-rm.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/safe-rm.sh"
work="$(safe_mktemp_dir)" || die "mktemp failed"
trap 'safe_rm_tmp "$work"' EXIT

# --- rules file: name TAB regex TAB pre TAB post TAB exempt ------------------------
# pre:    a regex the character before the match must not match
# post:   a regex the rest of the line after the match must not match (anchored)
# exempt: a regex the lower-cased match must not match
N='[0-9][0-9]?[0-9]?'
rule() { printf '%s\t%s\t%s\t%s\t%s\n' "$@" >>"$work/rules"; }
: >"$work/rules"
rule agent-session "[Cc]laude-[Ss]ession:|claude[.]ai/(code|chat|share)/|chatgpt[.]com/(share|c|codex)/|chat[.]openai[.]com/(share|c)/|gemini[.]google[.]com/(share|app)/|g[.]co/gemini/share/" "" "" ""
if [ -n "${trackers// /}" ]; then
	rule tracker-id "(${trackers// /|})-[0-9]+" '[A-Za-z0-9_-]' '^[A-Za-z0-9]' ""
fi
rule tracker-url 'https?://tasks[.][A-Za-z0-9-]+[.][A-Za-z]' "" "" ""
rule home-path '(/Users/|/home/|[A-Za-z]:\\+[Uu]sers\\+)[A-Za-z0-9._-]+' '[A-Za-z0-9_.$}-]' "" \
	'^(/users/|/home/|[a-z]:\\+users\\+)(user|username|you|yourname|me|name|runner|tester|neo|u|ubuntu|admin|ci|build|builder|example|test|alice|bob|shared)$'
rule private-ip "(10[.]${N}|172[.](1[6-9]|2[0-9]|3[01])|192[.]168)[.]${N}[.]${N}" '[0-9A-Za-z.]' '^([0-9A-Za-z]|[.][0-9])' \
	'^(192[.]168[.](1|64)[.]|10[.]0[.][02][.])'
rule private-key '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----' "" "" ""

# Local rules, from this working tree and the main checkout.
local_files=("$top/.public-guard.local")
common="$(cd "$top" && cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)"
if [ -n "$common" ] && [ "$(cd "$common/.." && pwd -P)" != "$(cd "$top" && pwd -P)" ]; then
	local_files+=("$common/../.public-guard.local")
fi
for f in "${local_files[@]}"; do
	[ -f "$f" ] || continue
	n=0
	# shellcheck disable=SC2094 # rule() appends to $work/rules, not to $f
	while IFS= read -r line || [ -n "$line" ]; do
		n=$((n + 1))
		case "$line" in '' | '#'*) continue ;; esac
		[ -n "${line//[[:space:]]/}" ] || continue
		rule "local:$(basename "$f"):$n" "$line" "" "" ""
	done <"$f"
done

allow="$top/.public-guard.allow"
[ -f "$allow" ] || allow=/dev/null

# --- the scanner --------------------------------------------------------------------
# Reads LABEL TAB PATH TAB TEXT lines; PATH is empty for commit messages.
scan() {
	awk -v rulesf="$work/rules" -v allowf="$allow" '
	function glob2re(g,   r, i, c) {
		r = "^"
		for (i = 1; i <= length(g); i++) {
			c = substr(g, i, 1)
			if (c == "*") r = r ".*"
			else if (c == "?") r = r "."
			else if (index("\\.^$+(){}[]|", c)) r = r "\\" c
			else r = r c
		}
		return r "$"
	}
	BEGIN {
		FS = "\t"
		while ((getline l < rulesf) > 0) {
			split(l, f, "\t"); rn++
			rname[rn] = f[1]; rre[rn] = f[2]; rpre[rn] = f[3]; rpost[rn] = f[4]; rex[rn] = f[5]
		}
		while ((getline l < allowf) > 0) {
			if (l ~ /^[ \t]*(#|$)/ || index(l, "\t") == 0) continue
			an++; aglob[an] = glob2re(substr(l, 1, index(l, "\t") - 1)); are[an] = substr(l, index(l, "\t") + 1)
		}
	}
	{
		label = $1; path = $2; text = substr($0, length($1) + length($2) + 3)
		for (i = 1; i <= rn; i++) {
			s = text; off = 0
			while (s != "" && match(s, rre[i])) {
				st = off + RSTART; len = RLENGTH > 0 ? RLENGTH : 1
				tok = substr(text, st, RLENGTH); ok = 1
				if (rpre[i] != "" && st > 1 && substr(text, st - 1, 1) ~ rpre[i]) ok = 0
				if (ok && rpost[i] != "" && substr(text, st + RLENGTH) ~ rpost[i]) ok = 0
				if (ok && rex[i] != "" && tolower(tok) ~ rex[i]) ok = 0
				if (ok && path != "") for (a = 1; a <= an; a++) if (path ~ aglob[a] && tok ~ are[a]) { ok = 0; break }
				if (ok) { printf "%s: %s: %s\n", label, rname[i], tok; hits[rname[i]]++; total++ }
				off = st + len - 1; s = substr(text, off + 1)
			}
		}
	}
	END {
		if (!total) exit 0
		hint["agent-session"] = "remove the session trailer or link (git commit --amend, or reword older commits); the commit-msg hook strips the trailer by itself"
		hint["tracker-id"] = "describe the issue in words, or link a public issue, instead of a private tracker ID"
		hint["tracker-url"] = "do not link the private tracker; describe the issue in words"
		hint["home-path"] = "use ~ or $HOME, a path relative to the repository, or a generic name (/home/user, /Users/you)"
		hint["private-ip"] = "use a neutral example address (192.168.1.x; 10.0.2.x or 192.168.64.x for VM NAT); an intentional exception goes in .public-guard.allow"
		hint["private-key"] = "remove the key and rotate it; tests generate their keys at run time"
		printf "\npublic-guard: %d hit(s)\n", total
		for (r in hits) {
			h = hint[r]
			if (h == "" && r ~ /^local:/) h = "a private name listed in .public-guard.local: replace it with a generic one"
			printf "  %-28s %4d  fix: %s\n", r, hits[r], h
		}
		exit 1
	}' "$@"
}

# Unified diff (git diff / git log -p, -U0) to LABEL TAB PATH TAB TEXT, added
# lines only; commit messages framed by \001COMMIT <sha> ... \001ENDMSG.
from_diff() {
	awk '
	function emit(label, path, text) { printf "%s\t%s\t%s\n", label, path, text }
	/^\001COMMIT / { commit = substr($0, 9); inmsg = 1; mline = 0; scissors = 0; next }
	inmsg {
		t = $0; end = index(t, "\001ENDMSG")
		if (end) t = substr(t, 1, end - 1)
		if (!end || t != "") { mline++; emit(commit " message line " mline, "", t) }
		if (end) inmsg = 0
		next
	}
	/^diff --git / { inhdr = 1; path = ""; next }
	inhdr && /^\+\+\+ / {
		p = substr($0, 5); gsub(/^"|"$/, "", p)
		if (p == "/dev/null") path = ""; else { sub(/^b\//, "", p); path = p }
		next
	}
	/^@@ / {
		inhdr = 0; h = $0; sub(/^@@ -[0-9,]+ \+/, "", h); sub(/[ ,].*/, "", h); ln = h + 0
		next
	}
	!inhdr && /^\+/ && path != "" {
		emit((commit != "" ? commit " " : "") path ":" ln, path, substr($0, 2)); ln++
		next
	}'
}

diff_opts=(-c core.quotePath=false)
diff_flags=(-U0 --no-color --no-ext-diff --no-textconv --no-renames)

commits() {
	git -C "$top" "${diff_opts[@]}" log -p "${diff_flags[@]}" --format='%x01COMMIT %h%n%B%x01ENDMSG' "$@" >"$work/input" ||
		die "git log $* failed"
	from_diff <"$work/input" | scan -
}

hooks_hint() {
	[ -n "${CI:-}" ] && return
	[ -n "$(git -C "$top" config --get core.hooksPath)" ] && return
	echo "public-guard: hint: the git hooks that run this guard are not enabled in this clone: make hooks" >&2
}

zero() { [ -z "$1" ] || [[ "$1" =~ ^0+$ ]]; }

mode="${1:-}"
[ $# -gt 0 ] && shift
case "$mode" in
	tree)
		hooks_hint
		pats=()
		while IFS=$'\t' read -r _ re _; do pats+=(-e "$re"); done <"$work/rules"
		git -C "$top" grep -z -n -I -E "${pats[@]}" >"$work/input"
		rc=$?
		[ $rc -le 1 ] || die "git grep failed (an invalid regex in .public-guard.local?)"
		# path NUL line NUL text -> LABEL TAB PATH TAB TEXT
		tr '\0' '\t' <"$work/input" | awk 'BEGIN { FS = "\t" } { t = substr($0, length($1) + length($2) + 3); printf "%s:%s\t%s\t%s\n", $1, $2, $1, t }' | scan -
		;;
	staged)
		git -C "$top" "${diff_opts[@]}" diff --cached "${diff_flags[@]}" >"$work/input" || die "git diff --cached failed"
		from_diff <"$work/input" | scan -
		;;
	message)
		[ $# -eq 1 ] && [ -f "$1" ] || usage
		# What git keeps: no # comment lines, nothing after the scissors line.
		awk '/^# -+ >8 -+$/ { exit } /^#/ { next } { printf "commit message line %d\t\t%s\n", NR, $0 }' "$1" | scan -
		;;
	commits)
		[ $# -ge 1 ] || usage
		commits "$@"
		;;
	pushed)
		[ $# -ge 2 ] || usage
		old="$1" new="$2" remote="${3:-}"
		zero "$new" && exit 0 # a branch deletion
		if ! zero "$old" && git -C "$top" cat-file -e "$old^{commit}" 2>/dev/null; then
			commits "$old..$new"
		elif [ -n "$remote" ]; then
			# A remote named by URL has no tracking branches: any remote's do.
			if git -C "$top" remote | grep -qxF -- "$remote"; then
				commits "$new" --not --remotes="$remote"
			else
				commits "$new" --not --remotes
			fi
		else
			commits -1 "$new"
		fi
		;;
	strip-session)
		[ $# -eq 1 ] && [ -f "$1" ] || usage
		# Drops the trailer lines; when that leaves blank lines at the very end,
		# those go too. Every other byte stays as it was.
		awk '
		/^[Cc]laude-[Ss]ession:/ { dropped++; next }
		{ line[++n] = $0 }
		END {
			if (dropped) while (n > 0 && line[n] ~ /^[ \t]*$/) n--
			for (i = 1; i <= n; i++) print line[i]
			if (dropped) printf "public-guard: removed the agent session trailer from the commit message\n" > "/dev/stderr"
			exit dropped ? 0 : 3
		}' "$1" >"$work/msg"
		case $? in
			0) cat "$work/msg" >"$1" ;;
			3) ;; # nothing to strip: the file is left untouched
			*) die "could not rewrite $1" ;;
		esac
		;;
	*) usage ;;
esac
