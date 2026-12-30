#!/usr/bin/env bash
# The test gate, suites side by side: build once, then the Go tests, vitest,
# the lab pages and every browser suite with at most JOBS running at a time.
#
#   scripts/gate.sh                  everything the gate covers (make gate)
#   scripts/gate.sh e2e              one group: unit | labs | e2e
#   scripts/gate.sh go relay theme-ui   suites by name (--list shows them)
#   scripts/gate.sh --list
#
# Every suite gets its own ports and data: run.sh starts its own server on a
# free port with a mktemp data directory; the labs get their Vite port from
# scripts/free-port.sh. The server binary is built once here and only read.
#
# Two suites run with no other browser suite beside them (GATE_SERIAL; the Go
# tests and vitest still can):
#   relay        starts and stops a Caddy container, and a docker bridge
#                coming or going changes the host's network under every
#                Chromium on it (ERR_NETWORK_CHANGED, dropped sessions);
#   screenshare  asserts on video pacing (frames drawn every ~33 ms, a send
#                clock within 4 ms): it missed in 4 of 5 runs with only one
#                lab page beside it, 1 of 5 alone.
#   screenshare-net  six browsers encoding and decoding a big share through
#                shaped links, then links that change mid-share, asserting on
#                frame rates, freezes and how fast layers follow: it needs
#                the machine's CPU to itself as much as screenshare does.
#
# camera (camera-e2e.mjs) is not serial: it checks that frames are decoded and
# drawn (10+ fps, a capped viewer at 3-12 fps), not how evenly, so a busy
# machine beside it does not fail it the way it fails screenshare's pacing.
# It does run three 720p encoders and six decoders in its grid step, so it
# gets the one retry alone (GATE_RETRY) for a frame rate a starved CPU missed.
#
# Knobs (environment):
#   JOBS          suites at once (default 6; JOBS=1 is the old sequential gate)
#   GATE_BUILD    0 skips `make server` (the binary and web/dist must exist)
#   GATE_TIMEOUT  seconds before a suite is killed and failed (default 900)
#   GATE_SERIAL   suites with no other browser suite beside them, run first
#                 in this order (default "relay screenshare screenshare-net")
#   GATE_RETRY    suites that, when they fail, run once more alone at the end;
#                 a pass there shows as "retry" in the summary, a second
#                 failure fails the gate (default "screenshare screenshare-net camera": their pacing
#                 and frame rate checks miss now and then on any busy machine, even alone)
#   GATE_QUIET    1: no live output, only start/finish lines and the summary
#   GATE_LOGS     where the per-suite logs go (default .gate/logs/<time>,
#                 with .gate/logs/latest pointing at the last run)
#
# Exit status: 0 when every suite passed, 1 otherwise.
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

JOBS="${JOBS:-6}"
GATE_BUILD="${GATE_BUILD:-1}"
GATE_TIMEOUT="${GATE_TIMEOUT:-900}"
GATE_SERIAL="${GATE_SERIAL-relay screenshare screenshare-net}"
GATE_RETRY="${GATE_RETRY-screenshare screenshare-net camera}"
GATE_QUIET="${GATE_QUIET:-0}"
[[ "$JOBS" =~ ^[1-9][0-9]*$ ]] || { echo "JOBS must be a positive number" >&2; exit 2; }

# --- the suites ------------------------------------------------------------------
# name -> command (run with bash -c from the repo root), and its group.
declare -A CMD GROUP
ORDER=()
add() { CMD[$1]="$3"; GROUP[$1]="$2"; ORDER+=("$1"); }

e2e_name() { local n="${1##*/}"; n="${n%.mjs}"; n="${n%-e2e}"; echo "${n%-test}"; }
mapfile -t E2E < <(make -s --no-print-directory e2e-list | tr ' ' '\n' | sed '/^$/d')
[ "${#E2E[@]}" -gt 0 ] || { echo "make e2e-list printed nothing" >&2; exit 2; }
declare -A E2E_TARGET
for t in "${E2E[@]}"; do E2E_TARGET[$(e2e_name "$t")]="$t"; done
e2e() { add "$1" e2e "E2E_TARGET=${E2E_TARGET[$1]} web/integration/run.sh"; unset 'E2E_TARGET[$1]'; }
lab() { add "$1" labs "make -s --no-print-directory $1 $2=\$(scripts/free-port.sh)"; }

[ -n "${E2E_TARGET[relay]:-}" ] && e2e relay
# The Go reference's own tests, with its in-process server as in CI's go job:
# NEO_SERVER_BIN (exported below for every suite) names the Rust release
# binary, which the parity scripts compare with Go by name.
add go unit 'env -u NEO_SERVER_BIN make -s --no-print-directory go-test'
# Seconds: nothing private in the tracked files, and the guard's self-test.
add public-guard unit 'make -s --no-print-directory public-guard'
# Seconds: the committed third-party notices match what `make notices` writes.
add notices unit 'make -s --no-print-directory notices-check'
# The typecheck `make test` runs is part of `npm run build` (make server).
add vitest unit 'cd web && npm test'
for n in "${!E2E_TARGET[@]}"; do e2e "$n"; done
lab dialogs-lab DIALOGS_LAB_PORT
lab vista-lab VISTA_LAB_PORT
lab theme-ui THEME_UI_PORT
lab screenshare-ui SCREENSHARE_UI_PORT
lab camera-ui CAMERA_UI_PORT
lab photo-viewer PHOTO_VIEWER_PORT
lab classic-ui CLASSIC_UI_PORT
lab avatar-ui AVATAR_UI_PORT
lab transfers-ui TRANSFERS_UI_PORT
lab status-ui STATUS_UI_PORT
# Not in E2E_ALL: it needs a server with a 1 MB attachment limit, which its
# make target passes to run.sh (E2E_SERVER_ARGS).
add transfers e2e 'make -s --no-print-directory e2e-transfers'
# Not in E2E_ALL: its make target builds server/bin/netimpair, the proxy it
# puts in front of every viewer.
add screenshare-net e2e 'make -s --no-print-directory e2e-screenshare-net'
# The Tauri desktop app (desktop-tauri/): cargo test, then its smoke suite, the
# real app against its own server. Without Rust (or, on Linux, WebKitGTK and a
# display) it passes with a SKIPPED line rather than failing the gate.
add desktop-tauri e2e 'if why=$(desktop-tauri/scripts/toolchain.sh); then make -s --no-print-directory desktop-tauri-test; else echo "desktop-tauri: SKIPPED: $why"; fi'
# The native macOS app (macos/): libneo's xcframework, swift test on the host
# (no prompts: no devices, no Keychain) and the Swift protobuf drift check.
# Without a Mac with Xcode and Go it passes with a SKIPPED line.
# It holds macos/build/xcframeworks.lock (lockf(1)) for the run, as ios-unit
# does: both rewrite macos/Frameworks/ and build the package from it.
add macos-unit unit 'if why=$(macos/scripts/toolchain.sh); then mkdir -p macos/build && lockf -k macos/build/xcframeworks.lock sh -c "make -s --no-print-directory macos-test && make -s --no-print-directory proto-swift-check"; else echo "macos-unit: SKIPPED: $why"; fi'
# The iPhone app (ios/): the shared package's platform-neutral tests on the
# iOS simulator (make ios-test: the iOS slices of the xcframeworks, then each
# scheme of IOS_TEST_SCHEMES, then the app's own tests in ios/Tests). Without
# a Mac with Xcode's iOS platform, Go and xcodegen it passes with a SKIPPED line.
# Under the same lock as macos-unit, so the two never run side by side.
add ios-unit unit 'if why=$(ios/scripts/toolchain.sh); then mkdir -p macos/build && lockf -k macos/build/xcframeworks.lock make -s --no-print-directory ios-test; else echo "ios-unit: SKIPPED: $why"; fi'
# Its end-to-end suite on the host's iOS simulators (make ios-e2e: two of
# them, IOS_SIM and IOS_SIM-2; the app silent and off the microphone, so no
# VM is needed), under the same lock: it builds the app from the
# xcframeworks and uses the simulator ios-unit tests on. Without the toolchain
# it passes with a SKIPPED line.
add ios-e2e e2e 'if why=$(ios/scripts/toolchain.sh); then mkdir -p macos/build && lockf -k macos/build/xcframeworks.lock make -s --no-print-directory ios-e2e; else echo "ios-e2e: SKIPPED: $why"; fi'
# Optional until the Rust core becomes a shipping dependency.
add rust-core unit 'export PATH="$PATH:$HOME/.cargo/bin"; if command -v cargo >/dev/null && command -v cbindgen >/dev/null; then make -s --no-print-directory rust-core; else echo "rust-core: SKIPPED: cargo and cbindgen required"; fi'
add rust-interop e2e 'export PATH="$PATH:$HOME/.cargo/bin"; if command -v cargo >/dev/null; then make -s --no-print-directory rust-interop; else echo "rust-interop: SKIPPED: cargo required"; fi'
# Watch tests share the generated companion project and iOS package cache.
add watch-unit unit 'if why=$(ios/scripts/watch-toolchain.sh); then mkdir -p macos/build && lockf -k macos/build/xcframeworks.lock make -s --no-print-directory watch-test; else echo "watch-unit: SKIPPED: $why"; fi'
add watch-e2e e2e 'if why=$(ios/scripts/watch-toolchain.sh); then mkdir -p macos/build && lockf -k macos/build/xcframeworks.lock make -s --no-print-directory watch-e2e; else echo "watch-e2e: SKIPPED: $why"; fi'
# Its end-to-end suite runs only in the mumble-neo-mac test VM (MACOS_GATE=1).
add macos-e2e e2e 'if [ "${MACOS_GATE:-}" != 1 ]; then echo "macos-e2e: SKIPPED: runs only with MACOS_GATE=1 (the mumble-neo-mac test VM)"; elif why=$(macos/scripts/toolchain.sh); then make -s --no-print-directory macos-e2e; else echo "macos-e2e: SKIPPED: $why"; fi'
# The .NET code of the native clients (dotnet/; windows-unit before it moved
# there): the host libraries, and dotnet test of the portable projects
# (dotnet/Neo.sln) on the host. Without a .NET 9 SDK, zig and Go it passes
# with a SKIPPED line.
add dotnet-unit unit 'if why=$(dotnet/scripts/toolchain.sh); then make -s --no-print-directory dotnet-test; else echo "dotnet-unit: SKIPPED: $why"; fi'
# The native Windows app (windows/): its end-to-end suite drives the app in
# the mumble-neo-win VM (WINDOWS_GATE=1 and the VM answering SSH).
add windows-e2e e2e 'if [ "${WINDOWS_GATE:-}" != 1 ]; then echo "windows-e2e: SKIPPED: runs only with WINDOWS_GATE=1 (and the mumble-neo-win VM up)"; elif ! windows/vm/ssh.sh "exit 0" >/dev/null 2>&1; then echo "windows-e2e: SKIPPED: the Windows VM does not answer over SSH (windows/vm/ssh.sh)"; else make -s --no-print-directory windows-e2e; fi'
# The native Linux app (linux/): its tests run in the mumble-neo-linux VM
# (make linux-test: PulseAudio null sinks, the echo cancellation loopback,
# D-Bus), under the VM lock (LINUX_GATE=1 and the VM answering SSH).
add linux-unit unit 'if [ "${LINUX_GATE:-}" != 1 ]; then echo "linux-unit: SKIPPED: runs only with LINUX_GATE=1 (and the mumble-neo-linux VM up)"; elif ! linux/vm/ssh.sh "exit 0" >/dev/null 2>&1; then echo "linux-unit: SKIPPED: the Linux VM does not answer over SSH (linux/vm/ssh.sh)"; else make -s --no-print-directory linux-test; fi'
# Its end-to-end suite drives the app in the VM's GNOME session from this
# host (make linux-e2e: builds it there, holds the VM lock for the run).
add linux-e2e e2e 'if [ "${LINUX_GATE:-}" != 1 ]; then echo "linux-e2e: SKIPPED: runs only with LINUX_GATE=1 (and the mumble-neo-linux VM up)"; elif ! linux/vm/ssh.sh "exit 0" >/dev/null 2>&1; then echo "linux-e2e: SKIPPED: the Linux VM does not answer over SSH (linux/vm/ssh.sh)"; else make -s --no-print-directory linux-e2e; fi'
# The Android app's JVM unit tests (Gradle, one JVM, ~40 s warm). It needs a
# JDK and the Android SDK; without them it passes with a SKIPPED line rather
# than failing the gate (`make android-sdk` installs them in user space).
# --no-daemon: no Gradle daemon left holding memory after the gate.
add android unit 'if android/scripts/sdk.sh --env >/dev/null 2>&1; then make -s --no-print-directory android-test ANDROID_GRADLE_FLAGS=--no-daemon; else echo "android: SKIPPED: no JDK 21 / Android SDK here (make android-sdk installs them; JAVA_HOME / ANDROID_HOME are used when set)"; fi'
add android-e2e e2e 'if [ -n "${ANDROID_SERIALS:-}" ]; then make -s --no-print-directory android-e2e; else echo "android-e2e: SKIPPED: set ANDROID_SERIALS to two dedicated booted emulators"; fi'
# Not in the default gate; ask for them by name.
add integration extra 'make -s --no-print-directory integration'
add go-integration extra 'env -u NEO_SERVER_BIN make -s --no-print-directory go-integration'

# Launch order: GATE_SERIAL in its order (relay leads, so the Go tests
# and vitest, which start beside it, have finished compiling by the time
# screenshare measures frame pacing); then longest first, so no long suite is
# left running alone at the end. Seconds each took alone on the dev
# box (JOBS=1); a suite not listed counts as 30.
declare -A EST=(
	[screenshare-net]=290 [dialogs-lab]=120 [transfers-ui]=110 [camera]=80 [screenshare]=70 [go]=60 [update]=42 [screenshare-ui]=42
	[settings]=28 [photo-viewer]=28 [avatar-ui]=27 [admin-settings]=26
	[default-voice]=26 [devices]=60 [e2ee]=24 [status]=19 [vista-lab]=18 [classic-ui]=16
	[desktop-tauri]=60 [android]=40 [android-e2e]=240 [macos-unit]=60 [ios-unit]=60 [ios-e2e]=150 [rust-core]=90 [rust-interop]=150 [watch-unit]=60 [watch-e2e]=150 [macos-e2e]=150 [dotnet-unit]=45 [windows-e2e]=180 [linux-unit]=120 [linux-e2e]=240 [admin]=15 [join]=15 [voice]=14 [theme-ui]=14 [status-ui]=25 [reconnect]=11 [avatar]=10
	[vitest]=8 [cert]=8 [e2e]=5 [unsupported]=3 [notices]=3
)
mapfile -t ORDER < <(for n in "${ORDER[@]}"; do
	k=99 i=0
	for s in $GATE_SERIAL; do [ "$s" = "$n" ] && k=$i; i=$((i + 1)); done
	printf '%02d %06d %s\n' "$k" $((999999 - ${EST[$n]:-30})) "$n"
done | sort | awk '{ print $3 }')

if [ "${1:-}" = --list ]; then
	for n in "${ORDER[@]}"; do printf '%-16s %-6s %s\n' "$n" "${GROUP[$n]}" "${CMD[$n]}"; done
	exit 0
fi

# --- which ones --------------------------------------------------------------------
want=()
if [ $# -eq 0 ]; then
	for n in "${ORDER[@]}"; do [ "${GROUP[$n]}" != extra ] && want+=("$n"); done
else
	declare -A pick
	for a in "$@"; do
		case "$a" in
			# The old name of dotnet-unit.
			windows-unit) pick[dotnet-unit]=1 ;;
			unit | labs | e2e) for n in "${ORDER[@]}"; do [ "${GROUP[$n]}" = "$a" ] && pick[$n]=1; done ;;
			*) [ -n "${CMD[$a]:-}" ] || { echo "unknown suite: $a (scripts/gate.sh --list)" >&2; exit 2; }; pick[$a]=1 ;;
		esac
	done
	for n in "${ORDER[@]}"; do [ -n "${pick[$n]:-}" ] && want+=("$n"); done
fi

is_serial() { [[ " $GATE_SERIAL " == *" $1 "* ]]; }

# --- logs and output ------------------------------------------------------------------
stamp="$(date +%Y%m%d-%H%M%S)"
logs="${GATE_LOGS:-$root/.gate/logs/$stamp}"
mkdir -p "$logs"
[ -z "${GATE_LOGS:-}" ] && ln -sfn "$stamp" "$root/.gate/logs/latest"

width=0
for n in "${want[@]}" build; do [ ${#n} -gt $width ] && width=${#n}; done
say() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
# Copies a suite's output to its log and, unless GATE_QUIET, to the terminal
# with the suite's name in front of every line.
prefixed() {
	if [ "$GATE_QUIET" = 1 ]; then cat >>"$2"; else
		tee -a "$2" | awk -v p="$(printf "[%-${width}s] " "$1")" '{ print p $0; fflush() }'
	fi
}

t0=$EPOCHREALTIME
elapsed() { awk -v a="$1" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.0f", b - a }'; }
mmss() { printf '%d:%02d' $(($1 / 60)) $(($1 % 60)); }

# --- build once ------------------------------------------------------------------------
if [ "$GATE_BUILD" != 0 ]; then
	build_target=server
	if [ -n "${NEO_SERVER_BIN:-}" ]; then
		build_target=web
	elif [ "${SERVER_IMPL:-rust}" = go ]; then
		build_target=go-server
	fi
	say "build: make $build_target"
	b0=$EPOCHREALTIME
	: >"$logs/build.log"
	make --no-print-directory "$build_target" > >(prefixed build "$logs/build.log") 2>&1
	rc=$?
	wait # the prefixer
	if [ $rc != 0 ]; then
		say "build FAILED (log: $logs/build.log)"
		exit 1
	fi
	say "build done in $(mmss "$(elapsed "$b0")")"
fi

# --- which server binary ----------------------------------------------------------------
# Decided once, here, through the one resolver every harness uses, and exported
# as NEO_SERVER_BIN so every suite below starts exactly this file. A wrong
# NEO_SERVER_BIN fails the whole gate now, before any suite runs; nothing falls
# back to another binary. Standalone Rust integration tests build their own
# executable and do not use this selector.
. "$root/scripts/lib/neo-server-bin.sh"
neo_resolve_server_bin
case $? in
	0) say "server binary under test: $NEO_SERVER_BIN ($("$NEO_SERVER_BIN" -version 2>&1 | head -1))" ;;
	2) say "the selected server binary is missing (suites that start one will skip); build it with make server" ;;
	*) exit 1 ;;
esac

# --- run --------------------------------------------------------------------------------
# One runner per suite, in the background. The suite gets its own process
# group so a timeout or Ctrl-C takes its whole tree down: the server, Vite,
# every Chromium. setsid where there is one (util-linux); macOS has none, so
# there perl makes the process a group leader before exec. Either way the
# pid stays the same, and it is also the group id that kill -- -pid needs.
# The exec matters: "own_group ... &" runs the function in a forked subshell
# whose pid is $!, so the subshell itself has to become the suite.
if command -v setsid >/dev/null 2>&1; then
	own_group() { exec setsid "$@"; }
else
	own_group() { exec perl -e 'setpgrp(0, 0) or die "setpgrp: $!"; exec @ARGV or die "exec: $!"' "$@"; }
fi
run_one() {
	local name="$1" s0=$EPOCHREALTIME rc
	: >"$logs/$name.log"
	own_group bash -c "${CMD[$name]}" </dev/null > >(prefixed "$name" "$logs/$name.log") 2>&1 &
	local pid=$!
	echo "$pid" >"$logs/.$name.pid"
	(
		for ((i = 0; i < GATE_TIMEOUT; i++)); do kill -0 "$pid" 2>/dev/null || exit 0; sleep 1; done
		echo "gate: $name timed out after ${GATE_TIMEOUT}s" >>"$logs/$name.log"
		kill -TERM -- "-$pid" 2>/dev/null
		for ((i = 0; i < 20; i++)); do kill -0 -- "-$pid" 2>/dev/null || exit 0; sleep 1; done
		kill -KILL -- "-$pid" 2>/dev/null
	) &
	wait "$pid"
	rc=$?
	wait # the watchdog and the prefixer
	echo "$rc $(elapsed "$s0")" >"$logs/.$name.status"
}

declare -A RUNNER=() # runner pid -> name
cancel() {
	trap - INT TERM
	say "interrupted: stopping the running suites"
	for f in "$logs"/.*.pid; do [ -f "$f" ] && kill -TERM -- "-$(cat "$f")" 2>/dev/null; done
	sleep 2
	for f in "$logs"/.*.pid; do [ -f "$f" ] && kill -KILL -- "-$(cat "$f")" 2>/dev/null; done
	exit 130
}
trap cancel INT TERM

queue=("${want[@]}")
e2es=0    # e2e suites running
labs=0    # lab suites running
serial="" # the GATE_SERIAL suite running, if any
say "running ${#queue[@]} suites, ${JOBS} at a time; logs in $logs"

# Whether n may start beside what is running now: the Go tests and vitest
# always; a browser suite never beside a serial one, and a serial one only
# when no browser suite runs.
may_start() {
	local n="$1"
	case "${GROUP[$n]}" in e2e | labs) ;; *) return 0 ;; esac
	[ -n "$serial" ] && return 1
	is_serial "$n" && [ $((e2es + labs)) -gt 0 ] && return 1
	return 0
}
# The first queued suite that may start now, or nothing.
next() {
	local n
	for n in "${queue[@]}"; do may_start "$n" && { echo "$n"; return; }; done
}
# Book-keeping when a suite starts (+1) or ends (-1).
count() {
	case "${GROUP[$1]}" in e2e) e2es=$((e2es + $2)) ;; labs) labs=$((labs + $2)) ;; esac
	if [ "$2" = 1 ]; then
		is_serial "$1" && serial="$1"
	else
		[ "$serial" = "$1" ] && serial=""
	fi
}
drop() { local n out=(); for n in "${queue[@]}"; do [ "$n" != "$1" ] && out+=("$n"); done; queue=("${out[@]}"); }

while [ ${#queue[@]} -gt 0 ] || [ ${#RUNNER[@]} -gt 0 ]; do
	while [ ${#RUNNER[@]} -lt "$JOBS" ] && [ ${#queue[@]} -gt 0 ]; do
		n="$(next)"
		[ -n "$n" ] || break
		drop "$n"
		count "$n" 1
		if [ "$serial" = "$n" ]; then say "start $n (no other browser suite beside it)"; else say "start $n"; fi
		run_one "$n" &
		RUNNER[$!]="$n"
	done
	wait -n
	for pid in "${!RUNNER[@]}"; do
		kill -0 "$pid" 2>/dev/null && continue
		wait "$pid" 2>/dev/null
		n="${RUNNER[$pid]}"
		unset 'RUNNER[$pid]'
		read -r rc secs <"$logs/.$n.status" 2>/dev/null || { rc=1; secs=0; }
		count "$n" -1
		if [ "$rc" = 0 ]; then say "PASS $n ($(mmss "$secs"))"; else say "FAIL $n ($(mmss "$secs"), exit $rc)"; fi
	done
done

# --- one more try, alone, for the timing-sensitive ones ------------------------------------
# A GATE_RETRY suite that failed runs once more with nothing beside it, as
# docs/ci.md says to treat timing-sensitive tests: a repeat failure is real.
# The first attempt's log stays as <name>.try1.log.
declare -A FLAKY=()
for n in "${want[@]}"; do
	[[ " $GATE_RETRY " == *" $n "* ]] || continue
	read -r rc _ <"$logs/.$n.status" 2>/dev/null || rc=1
	[ "$rc" = 0 ] && continue
	read -r _ secs1 <"$logs/.$n.status" 2>/dev/null || secs1=0
	mv "$logs/$n.log" "$logs/$n.try1.log"
	say "retry $n alone (it failed beside the others; log of that try: $logs/$n.try1.log)"
	run_one "$n"
	read -r rc secs <"$logs/.$n.status" 2>/dev/null || { rc=1; secs=0; }
	echo "$rc $((secs + secs1))" >"$logs/.$n.status"
	if [ "$rc" = 0 ]; then FLAKY[$n]=1; say "PASS $n on the retry ($(mmss "$secs"))"; else say "FAIL $n again ($(mmss "$secs"), exit $rc)"; fi
done
trap - INT TERM

# --- summary ------------------------------------------------------------------------------
total=$(elapsed "$t0")
failed=()
sum=0
summary="$logs/summary.txt"
{
	echo ""
	printf "%-${width}s  %-6s  %6s  %s\n" suite result time log
} >"$summary"
for n in "${want[@]}"; do
	read -r rc secs <"$logs/.$n.status" 2>/dev/null || { rc=1; secs=0; }
	sum=$((sum + secs))
	if [ "$rc" != 0 ]; then r=FAIL; failed+=("$n"); elif [ -n "${FLAKY[$n]:-}" ]; then r=retry; else r=pass; fi
	printf "%-${width}s  %-6s  %6s  %s\n" "$n" "$r" "$(mmss "$secs")" "$logs/$n.log" >>"$summary"
done
[ ${#FLAKY[@]} -gt 0 ] && printf '\nretry: failed beside the other suites, passed alone (first try in <name>.try1.log): %s\n' "${!FLAKY[*]}" >>"$summary"
{
	echo ""
	echo "wall $(mmss "$total") with JOBS=$JOBS; the suites add up to $(mmss "$sum") one after another"
	if [ ${#failed[@]} -gt 0 ]; then echo "gate: FAILED: ${failed[*]}"; else echo "gate: all ${#want[@]} suites passed"; fi
} >>"$summary"
cat "$summary"
rm -f "$logs"/.*.pid

if [ ${#failed[@]} -gt 0 ]; then
	for n in "${failed[@]}"; do
		echo ""
		echo "--- $n (last 40 lines of $logs/$n.log) ---"
		tail -n 40 "$logs/$n.log"
	done
	exit 1
fi
exit 0
