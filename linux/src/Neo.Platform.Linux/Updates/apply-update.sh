#!/bin/sh
# Applies a staged Mumble Neo AppImage update (AppImageUpdateInstaller.cs
# writes this file to a folder of its own under ~/.cache/mumble-neo/update
# and starts it with /bin/sh, in a systemd user scope of its own (or a
# session of its own, setsid), and waits for --started-file before it quits;
# the windows/ twin is apply-update.ps1). POSIX sh: it runs
# with the host's shell and tools, never anything from the AppImage's mount,
# which goes away with the app.
#
#   1. wait    for the app (--app-pid) to quit             fail: nothing changed; no relaunch (it still runs)
#   2. backup  hard link the AppImage to --backup          fail: nothing changed; relaunch the AppImage
#              (a copy where the filesystem has no hard links)
#   3. swap    rename --staging over the AppImage          fail: backup removed; relaunch the AppImage
#   4. launch  start the new AppImage, wait for its ready file
#              exits first: rename the backup over it; relaunch the old one
#      ready: remove the backup; done. Still starting after --ready-seconds:
#      the backup stays (the next launch's clean-up removes it).
#
# Each rename is within one directory, so it is atomic: at every moment the
# AppImage's path is either the old file or the new one, never missing, and
# the backup is a second name of the old file until it is no longer needed.
# If even the rollback rename fails, the old build is started from the
# backup and the outcome says where it is.
#
# The outcome goes to --result as JSON (ok, version, build, step, message,
# log) and the relaunched app (old or new) gets its path as
# NEO_UPDATE_RESULT. NEO_UPDATE_TEST_FAIL=backup|swap|launch makes that step
# fail on purpose (the tests and the VM check of the rollbacks; launch makes
# the new build exit before it says it is up, through NEO_UPDATE_TEST_CRASH);
# the app never sets it.
set -u

wait_seconds=60
ready_seconds=90
app_log=/dev/null
started_file='' app_pid='' appimage='' staging='' backup='' version='' build='' result='' log='' ready_file=''
while [ $# -ge 2 ]; do
	case "$1" in
	--app-pid) app_pid=$2 ;;
	--appimage) appimage=$2 ;;
	--staging) staging=$2 ;;
	--backup) backup=$2 ;;
	--version) version=$2 ;;
	--build) build=$2 ;;
	--result) result=$2 ;;
	--log) log=$2 ;;
	--ready-file) ready_file=$2 ;;
	--app-log) app_log=$2 ;;
	--started-file) started_file=$2 ;;
	--wait-seconds) wait_seconds=$2 ;;
	--ready-seconds) ready_seconds=$2 ;;
	*) echo "apply-update.sh: unknown option $1" >&2; exit 2 ;;
	esac
	shift 2
done
for v in app_pid appimage staging backup version build result log ready_file; do
	eval "[ -n \"\$$v\" ]" || { echo "apply-update.sh: --$(echo "$v" | tr _ -) is required" >&2; exit 2; }
done
case "$build" in *[!0-9]*) echo "apply-update.sh: --build must be a number" >&2; exit 2 ;; esac

fail_at="${NEO_UPDATE_TEST_FAIL:-}"
unset NEO_UPDATE_TEST_FAIL NEO_UPDATE_TEST_CRASH NEO_UPDATE_READY_FILE NEO_UPDATE_RESULT
# The terminal the app was started from may close meanwhile.
trap '' HUP
exec </dev/null >>"$log" 2>&1
# The app waits for this before it quits.
[ -z "$started_file" ] || : >"$started_file"

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

json() { printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

# outcome <true|false> <step> <message>: written whole, then renamed into place.
outcome() {
	printf '{"ok":%s,"version":"%s","build":%s,"step":"%s","message":"%s","log":"%s"}\n' \
		"$1" "$(json "$version")" "$build" "$(json "$2")" "$(json "$3")" "$(json "$log")" >"$result.tmp" &&
		mv -f "$result.tmp" "$result"
}

# alive <pid>: running, and not a zombie waiting for its parent.
alive() {
	kill -0 "$1" 2>/dev/null || return 1
	if [ -r "/proc/$1/stat" ]; then
		st=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -c1)
	else
		st=$(ps -o stat= -p "$1" 2>/dev/null | cut -c1)
	fi
	[ "$st" != Z ]
}

# start_app <path> <1: wants the ready file>: started_pid is its pid.
start_app() {
	(
		trap - HUP
		NEO_UPDATE_RESULT="$result"
		export NEO_UPDATE_RESULT
		if [ "$2" = 1 ]; then
			NEO_UPDATE_READY_FILE="$ready_file"
			export NEO_UPDATE_READY_FILE
			if [ "$fail_at" = launch ]; then NEO_UPDATE_TEST_CRASH=1; export NEO_UPDATE_TEST_CRASH; fi
		fi
		cd "${HOME:-/}" 2>/dev/null || cd /
		exec "$1" </dev/null >>"$app_log" 2>&1
	) &
	started_pid=$!
	say "start $1 (pid $started_pid)"
}

say "update to $version ($build): $appimage from $staging, app pid $app_pid${fail_at:+, failing at $fail_at}"

# 1. Wait for the app to quit.
n=0
while alive "$app_pid"; do
	n=$((n + 1))
	if [ "$n" -ge $((wait_seconds * 5)) ]; then
		say "the app did not quit within $wait_seconds s"
		outcome false wait "Mumble Neo did not quit, so the update was not installed."
		exit 1
	fi
	sleep 0.2
done

if [ ! -f "$staging" ] || [ ! -x "$staging" ]; then
	say "the staged update $staging is missing or not executable"
	outcome false backup "The downloaded update is missing."
	start_app "$appimage" 0
	exit 1
fi

# 2. A second name for the AppImage as it is.
rm -f "$backup"
err=''
if [ "$fail_at" = backup ]; then
	err="NEO_UPDATE_TEST_FAIL=backup"
elif ln "$appimage" "$backup" 2>/dev/null; then
	say "linked $appimage -> $backup"
elif cp -p "$appimage" "$backup"; then
	say "copied $appimage -> $backup (no hard links here)"
else
	err="cannot copy $appimage to $backup"
fi
if [ -n "$err" ]; then
	say "backup failed: $err"
	rm -f "$backup"
	outcome false backup "The current version could not be set aside ($err)."
	start_app "$appimage" 0
	exit 1
fi

# 3. The new AppImage in its place: one rename(2) in the same directory.
if [ "$fail_at" = swap ]; then
	err="NEO_UPDATE_TEST_FAIL=swap"
elif ! mv -f "$staging" "$appimage"; then
	err="cannot rename $staging over $appimage"
fi
if [ -n "$err" ]; then
	say "swap failed: $err"
	rm -f "$backup"
	outcome false swap "The new version could not be put in place ($err)."
	start_app "$appimage" 0
	exit 1
fi
say "renamed $staging -> $appimage"

# 4. Start it; it writes the ready file once its window is up.
rm -f "$ready_file"
outcome true "" ""
start_app "$appimage" 1
new_pid=$started_pid
state=timeout
n=0
while [ "$n" -lt $((ready_seconds * 5)) ]; do
	if [ -e "$ready_file" ]; then state=ready; break; fi
	if ! alive "$new_pid"; then state=exited; break; fi
	sleep 0.2
	n=$((n + 1))
done
code=''
if [ "$state" = exited ]; then
	wait "$new_pid" 2>/dev/null
	code=" (exit code $?)"
fi
say "new version: $state$code"

if [ "$state" = exited ]; then
	# Put the old one back: the backup renamed over the AppImage.
	if mv -f "$backup" "$appimage"; then
		say "renamed $backup -> $appimage"
		outcome false launch "The new version did not start, so the previous one was put back."
		start_app "$appimage" 0
	else
		say "cannot put $backup back"
		outcome false launch "The new version did not start; the previous one is at $backup."
		start_app "$backup" 0
	fi
	exit 1
fi

if [ "$state" = ready ]; then
	rm -f "$backup"
	say "removed $backup"
else
	say "still starting after $ready_seconds s: keeping $backup"
fi
say "done"
exit 0
