#!/usr/bin/env bash
# lock.sh [-w seconds] [-n name] -- command [args...]
#
# Runs the command holding the VM's lock, so only one agent at a time builds
# in or drives the desktop of the shared Linux VM. Others wait (default:
# forever; -w gives up after that many seconds with exit 75).
#
#   linux/vm/lock.sh -- linux/vm/ssh.sh 'cd ~/neo/mylane && dotnet build'
#   linux/vm/lock.sh -w 1800 -- bash -c 'linux/vm/sync.sh . mylane && linux/vm/ssh.sh ...'
#
# The lock is flock(2) on a file in the host-wide cache dir $NEO_LINUXVM_CACHE
# (not the Windows VM's, so the two never contend), through perl, since
# macOS has no flock(1). The kernel drops it when the holder exits, crashes or
# is killed, so a lock can never go stale. -n picks another lock (default
# "vm"), e.g. a finer one for GUI-only work. While waiting, it prints who holds
# the lock (pid and command, written by the holder).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

wait_s=-1 name=vm
while [ $# -gt 0 ]; do
	case "$1" in
		-w) wait_s="$2"; shift 2 ;;
		-n) name="$2"; shift 2 ;;
		--) shift; break ;;
		*) break ;;
	esac
done
[ $# -gt 0 ] || linuxvm_die "usage: lock.sh [-w seconds] [-n name] -- command [args...]"
mkdir -p "$NEO_LINUXVM_CACHE"
lockfile="$NEO_LINUXVM_CACHE/$name.lock"

# perl takes the lock, records the holder, and runs the command as its child,
# holding the lock until the command ends (it exits with the command's
# status; TERM, INT and HUP are passed on). The lock's fd is close-on-exec,
# so the command never sees it: it used to be exec'd in perl's place with the
# fd inherited, and `lock.sh -- linux/vm/ssh.sh ...` then dropped the lock at
# once, because ssh closes every inherited fd above 2 when it starts (and
# `bash -c` execs its last command, so ssh became the holder).
exec perl -MFcntl=:flock,F_SETFD,FD_CLOEXEC -MPOSIX=:sys_wait_h -e '
	my ($file, $wait, @cmd) = @ARGV;
	open(my $fh, "+>>", $file) or die "lock.sh: $file: $!\n";
	fcntl($fh, F_SETFD, FD_CLOEXEC);
	my $start = time; my $told = 0;
	until (flock($fh, LOCK_EX | LOCK_NB)) {
		if (!$told) {
			seek($fh, 0, 0); my $who = <$fh> // "?"; chomp $who;
			print STDERR "lock.sh: waiting for $file (held by $who)\n"; $told = 1;
		}
		if ($wait >= 0 && time - $start >= $wait) { print STDERR "lock.sh: gave up after ${wait}s\n"; exit 75 }
		select(undef, undef, undef, 0.5);
	}
	truncate($fh, 0); seek($fh, 0, 0);
	syswrite($fh, "pid $$ since " . localtime() . ": @cmd\n");
	my $pid = fork() // die "lock.sh: fork: $!\n";
	if ($pid == 0) { exec { $cmd[0] } @cmd or do { print STDERR "lock.sh: exec $cmd[0]: $!\n"; POSIX::_exit(127) } }
	$SIG{$_} = sub { kill $_[0], $pid } for qw(TERM INT HUP);
	while (waitpid($pid, 0) == -1) { last unless $!{EINTR} }
	exit(WIFEXITED($?) ? WEXITSTATUS($?) : 128 + WTERMSIG($?));
' "$lockfile" "$wait_s" "$@"
