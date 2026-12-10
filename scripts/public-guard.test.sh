#!/usr/bin/env bash
# Self-test of scripts/public-guard.sh and the hooks in .githooks/: builds
# throwaway repositories under a scratch directory and checks that every rule
# fires, that the exceptions and local rules work, that the commit-msg hook
# removes the session trailer and keeps the rest of the message byte for byte,
# and that clean input passes. Part of the public-guard gate suite.
#
#   scripts/public-guard.test.sh       (VERBOSE=1 shows the guard's output)
#
# The forbidden strings below are put together from pieces so that this file
# does not trip the guard itself.
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/safe-rm.sh
. "$root/scripts/lib/safe-rm.sh"
tmp="$(safe_mktemp_dir)" || exit 2
trap 'safe_rm_tmp "$tmp"' EXIT

# No user or system git configuration (signing, templates, global hooks).
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
unset CI PUBLIC_GUARD_TRACKERS

# The forbidden things.
SESSION="Claude""-Session: https://claude"".ai/code/session_0123"
TRACKER="TN""-123"
TRACKER_URL="https://tasks"".example.org/issue/1"
HOME_MAC="/Users""/jdoe/projects/x"
# shellcheck disable=SC1003 # a backslash, not an escape
HOME_WIN='C:\'"Users"'\jdoe\x'
p=192.168
IP="$p.77.5"
TEN="10.9.9"
TEN="$TEN.9" # outside the neutral 10.0.x ranges
KEY="-----BEGIN ""OPENSSH PRIVATE KEY-----"
# Things that look close but are fine.
CLEAN="hello $p.1.10 $p.64.1 10.0.2.2 10.0.0.1 /home/user /Users/you v10.4.0.0 10.4.0.0p1 \$dir/home/x ~/x TN 2001:db8::1"

passed=0 failed=()
ok() { passed=$((passed + 1)); [ -n "${VERBOSE:-}" ] && echo "ok   $1"; return 0; }
ko() { failed+=("$1"); echo "FAIL $1" >&2; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/     /' >&2; return 0; }
# expect NAME STATUS PATTERN CMD...: CMD exits STATUS and its output (stdout
# and stderr) matches the grep -E PATTERN (empty: anything).
expect() {
	local name="$1" want="$2" pat="$3" out rc
	shift 3
	out="$("$@" 2>&1)"
	rc=$?
	[ -n "${VERBOSE:-}" ] && printf '%s\n' "$out" | sed 's/^/     | /'
	if [ "$rc" != "$want" ]; then ko "$name (exit $rc, want $want)" "$out"
	elif [ -n "$pat" ] && ! grep -qE -- "$pat" <<<"$out"; then ko "$name (no /$pat/ in the output)" "$out"
	else ok "$name"; fi
}

# A repository with the guard and the hooks copied in (untracked), hooks on.
new_repo() {
	local d="$tmp/$1"
	git init -q -b main "$d"
	mkdir -p "$d/scripts/lib" "$d/.githooks"
	cp "$root/scripts/public-guard.sh" "$d/scripts/"
	cp "$root/scripts/lib/safe-rm.sh" "$d/scripts/lib/"
	cp "$root/.githooks/"* "$d/.githooks/"
	printf 'scripts/\n.githooks/\n.public-guard.local\n' >"$d/.git/info/exclude"
	git -C "$d" config core.hooksPath .githooks
	echo "$d"
}
G() { (cd "$1" && shift && "$@"); }

# --- tree ------------------------------------------------------------------------
r="$(new_repo tree)"
echo "$CLEAN" >"$r/clean.txt"
git -C "$r" add clean.txt
expect "tree: near misses pass" 0 "" G "$r" scripts/public-guard.sh tree

printf 'one\n%s\n' "$SESSION" >"$r/session.txt"
echo "see $TRACKER" >"$r/tracker.txt"
echo "$TRACKER_URL" >"$r/url.txt"
printf '%s\n%s\n' "$HOME_MAC" "$HOME_WIN" >"$r/home.txt"
echo "host $IP:8443" >"$r/ip.txt"
echo "$KEY" >"$r/key.pem"
git -C "$r" add .
expect "tree: agent-session" 1 '^session\.txt:2: agent-session' G "$r" scripts/public-guard.sh tree
expect "tree: tracker-id" 1 '^tracker\.txt:1: tracker-id' G "$r" scripts/public-guard.sh tree
expect "tree: tracker-url" 1 '^url\.txt:1: tracker-url' G "$r" scripts/public-guard.sh tree
expect "tree: home-path (macOS)" 1 '^home\.txt:1: home-path' G "$r" scripts/public-guard.sh tree
expect "tree: home-path (Windows)" 1 '^home\.txt:2: home-path' G "$r" scripts/public-guard.sh tree
expect "tree: private-ip" 1 '^ip\.txt:1: private-ip' G "$r" scripts/public-guard.sh tree
expect "tree: private-key" 1 '^key\.pem:1: private-key' G "$r" scripts/public-guard.sh tree
expect "tree: fix hints" 1 'private-key +1 +fix: ' G "$r" scripts/public-guard.sh tree
expect "tree: tracker prefixes are configurable" 1 'XY-9' env PUBLIC_GUARD_TRACKERS="XY TN" sh -c "echo 'XY''-9' >'$r/xy.txt' && git -C '$r' add xy.txt && cd '$r' && scripts/public-guard.sh tree"
expect "tree: untracked files are not scanned" 0 "" sh -c "cd '$r' && git rm -q --cached session.txt tracker.txt url.txt home.txt ip.txt key.pem xy.txt && scripts/public-guard.sh tree"

# Exceptions: .public-guard.allow.
echo "ban $TEN" >"$r/ban_test.go"
echo "ban $TEN" >"$r/ban.go"
printf '# tests\n*_test.go\t^10[.]\n' >"$r/.public-guard.allow"
git -C "$r" add ban_test.go .public-guard.allow
expect "allow: an exception passes" 0 "" G "$r" scripts/public-guard.sh tree
echo "ban $TEN $IP" >"$r/ban_test.go"
git -C "$r" add ban_test.go
expect "allow: only the matching text passes" 1 "ban_test\.go:1: private-ip: $IP" G "$r" scripts/public-guard.sh tree
git -C "$r" add ban.go
expect "allow: other paths still fail" 1 '^ban\.go:1: private-ip: 10\.9\.9\.9' G "$r" scripts/public-guard.sh tree
git -C "$r" rm -q --cached ban.go ban_test.go

# Local rules, also from the main checkout in a linked worktree.
echo "build on secret-box.lan" >"$r/local.txt"
git -C "$r" add local.txt
expect "local: no file, no rule" 0 "" G "$r" scripts/public-guard.sh tree
printf '# mine\n\nsecret-box[.]lan\n' >"$r/.public-guard.local"
expect "local: a rule from .public-guard.local" 1 '^local\.txt:1: local:\.public-guard\.local:3: secret-box\.lan' G "$r" scripts/public-guard.sh tree
git -C "$r" commit -q --no-verify -m base
git -C "$r" worktree add -q "$tmp/tree-wt" 2>/dev/null
cp -R "$r/scripts" "$tmp/tree-wt/"
expect "local: a worktree reads the main checkout's file" 1 'local\.txt:1: local:' G "$tmp/tree-wt" scripts/public-guard.sh tree
expect "local: an invalid regex is an error" 2 'git grep failed' sh -c "echo '(' >'$r/.public-guard.local' && cd '$r' && scripts/public-guard.sh tree"
printf 'secret-box[.]lan\n' >"$r/.public-guard.local"

expect "tree: hint when the hooks are off" 1 'make hooks' sh -c "cd '$r' && git config --unset core.hooksPath && scripts/public-guard.sh tree"
git -C "$r" config core.hooksPath .githooks

# --- message and the commit-msg hook ------------------------------------------------
m="$tmp/message.txt"
printf 'Subject\n\nBody with %s\n' "$TRACKER" >"$m"
expect "message: tracker-id in a message" 1 '^commit message line 3: tracker-id' G "$r" scripts/public-guard.sh message "$m"
printf 'Subject\n\nBody\n# a comment: %s\n# ------------------------ >8 ------------------------\n+%s\n' "$TRACKER" "$IP" >"$m"
expect "message: comments and the diff after the scissors are skipped" 0 "" G "$r" scripts/public-guard.sh message "$m"

r="$(new_repo hooks)"
echo x >"$r/a.txt"
git -C "$r" add a.txt
in="$tmp/in.txt"
printf 'Subject line\n\nBody, with  two spaces and a trailing space \n\tand a tab.\n\nCo-Authored-By: Someone <someone@example.com>\n%s\n' "$SESSION" >"$in"
printf 'Subject line\n\nBody, with  two spaces and a trailing space \n\tand a tab.\n\nCo-Authored-By: Someone <someone@example.com>\n' >"$tmp/want.txt"
expect "commit-msg: the commit goes through" 0 'removed the agent session trailer' G "$r" git commit -q --cleanup=verbatim -F "$in"
git -C "$r" cat-file commit HEAD | sed '1,/^$/d' >"$tmp/got.txt"
if cmp -s "$tmp/got.txt" "$tmp/want.txt"; then ok "commit-msg: trailer gone, the rest byte for byte"; else ko "commit-msg: trailer gone, the rest byte for byte" "$(diff "$tmp/want.txt" "$tmp/got.txt")"; fi

echo y >>"$r/a.txt"
git -C "$r" add a.txt
printf 'Subject\n\nBody\n\n%s\n' "$SESSION" >"$in"
printf 'Subject\n\nBody\n' >"$tmp/want.txt"
G "$r" git commit -q --cleanup=verbatim -F "$in" 2>/dev/null
git -C "$r" cat-file commit HEAD | sed '1,/^$/d' >"$tmp/got.txt"
if cmp -s "$tmp/got.txt" "$tmp/want.txt"; then ok "commit-msg: a trailer alone leaves no blank tail"; else ko "commit-msg: a trailer alone leaves no blank tail" "$(diff "$tmp/want.txt" "$tmp/got.txt")"; fi

cp "$in" "$tmp/untouched"
printf 'Subject\n\nNothing to strip.\n' >"$in"
cp "$in" "$tmp/untouched"
G "$r" scripts/public-guard.sh strip-session "$in"
if cmp -s "$in" "$tmp/untouched"; then ok "strip-session: a clean message is left alone"; else ko "strip-session: a clean message is left alone"; fi

echo z >>"$r/a.txt"
git -C "$r" add a.txt
printf 'Fix it (%s)\n\n%s\n' "$TRACKER" "$SESSION" >"$in"
expect "commit-msg: anything else still fails the commit" 1 'commit-msg: .*must not be published' G "$r" git commit -q -F "$in"

# --- pre-commit (staged) ---------------------------------------------------------------
git -C "$r" commit -q -m "clean commit"
echo "$CLEAN" >"$r/b.txt"
git -C "$r" add b.txt
expect "pre-commit: clean staged changes pass" 0 "" G "$r" git commit -q -m "add b"
printf 'line\n%s\n' "$HOME_MAC" >>"$r/b.txt"
git -C "$r" add b.txt
expect "pre-commit: a forbidden added line fails" 1 '^b\.txt:3: home-path' G "$r" git commit -q -m "more b"
git -C "$r" commit -q --no-verify -m "more b (forced)"

# --- commits and pushed -----------------------------------------------------------------
base="$(git -C "$r" rev-parse HEAD)"
grep -v Users "$r/b.txt" >"$r/b2.txt" && mv "$r/b2.txt" "$r/b.txt"
git -C "$r" commit -q -am "drop the path"
expect "commits: a removed line is not a hit" 0 "" G "$r" scripts/public-guard.sh commits "$base..HEAD"
echo "$KEY" >"$r/k.pem"
git -C "$r" add k.pem
git -C "$r" commit -q --no-verify -m "add a key, see $TRACKER"
expect "commits: an added line" 1 '[0-9a-f]+ k\.pem:1: private-key' G "$r" scripts/public-guard.sh commits "$base..HEAD"
expect "commits: a message" 1 '[0-9a-f]+ message line 1: tracker-id' G "$r" scripts/public-guard.sh commits "$base..HEAD"
expect "pushed: no old commit means the last commit only" 1 'private-key' G "$r" scripts/public-guard.sh pushed 0000000000000000000000000000000000000000 HEAD
expect "pushed: a deletion is not checked" 0 "" G "$r" scripts/public-guard.sh pushed HEAD 0000000000000000000000000000000000000000
git -C "$r" rm -q k.pem
git -C "$r" commit -q -m "drop the key"
expect "pushed: a clean last commit passes" 0 "" G "$r" scripts/public-guard.sh pushed "" HEAD

# The pre-push hook against a bare remote.
git init -q --bare "$tmp/remote.git"
git -C "$r" remote add origin "$tmp/remote.git"
git -C "$r" push -q --no-verify origin main 2>/dev/null
echo "$IP" >"$r/c.txt"
git -C "$r" add c.txt
git -C "$r" commit -q --no-verify -m "c"
expect "pre-push: a forbidden commit is refused" 1 'c\.txt:1: private-ip' G "$r" git push -q origin main
git -C "$r" reset -q --hard HEAD~1
git -C "$r" checkout -q -b topic
echo fine >"$r/d.txt"
git -C "$r" add d.txt
git -C "$r" commit -q -m "d"
expect "pre-push: a new branch checks only its own commits" 0 "" G "$r" git push -q origin topic
echo "$TRACKER_URL" >"$r/e.txt"
git -C "$r" add e.txt
git -C "$r" commit -q --no-verify -m "e"
git -C "$r" checkout -q -b topic2
expect "pre-push: a new branch with a forbidden commit is refused" 1 'e\.txt:1: tracker-url' G "$r" git push -q origin topic2
expect "pre-push: an existing branch, the new commits" 1 'e\.txt:1: tracker-url' G "$r" git push -q origin topic

echo "public-guard test: ${passed} passed, ${#failed[@]} failed"
[ ${#failed[@]} -eq 0 ]
