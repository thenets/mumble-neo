#!/usr/bin/env bash
# Startup time, CPU and memory of a server binary in the voice scenario of
# docs/rust-port/baseline.md, RUNS times (default 3), one line per run:
#
#   NEO_SERVER_BIN=server/bin/mumble-neo scripts/rust-port/baseline.sh
#
# Each run: a fresh data dir and port; startup = process start to the first 200
# from GET /healthz; then the idle process is sampled, then server/test/voicebench
# (TALKERS talkers + LISTENERS listeners, DURATION) runs and the process's CPU
# time and resident set are read before and during/after it.
#   startup_ms        spawn -> first healthy /healthz answer (polled every 5 ms)
#   idle_rss_mb       resident set 2 s after startup
#   cpu_s             CPU seconds (user+system) used during the scenario
#   cpu_pct           cpu_s / scenario wall seconds (100 = one core)
#   peak_rss_mb       highest resident set sampled (every 250 ms) in the scenario
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bin="$("$root/scripts/rust-port/server-bin.sh")" || exit 1
runs="${RUNS:-3}"
talkers="${TALKERS:-4}"; listeners="${LISTENERS:-4}"; duration="${DURATION:-30s}"
work="$(mktemp -d)"
trap 'kill "${pid:-0}" 2>/dev/null; rm -rf "$work"' EXIT
(cd "$root/server" && CGO_ENABLED=0 go build -o "$work/voicebench" ./test/voicebench) || exit 1

# ps cputime "[h:]m:ss.cc" -> seconds
cpu() { ps -o cputime= -p "$1" | awk '{n=split($1,a,":"); s=0; for(i=1;i<=n;i++) s=s*60+a[i]; print s}'; }
rss() { ps -o rss= -p "$1" | awk '{printf "%.1f\n", $1/1024}'; }
now() { python3 -c 'import time; print(time.time())'; }

for i in $(seq "$runs"); do
	port="$("$root/scripts/free-port.sh")"
	data="$work/data$i"; mkdir -p "$data"
	t0="$(now)"
	"$bin" -listen "127.0.0.1:$port" -data-dir "$data" -mumble-classic=false >"$work/server$i.log" 2>&1 &
	pid=$!
	until curl -ksf -o /dev/null "https://127.0.0.1:$port/healthz"; do
		kill -0 "$pid" 2>/dev/null || { echo "run $i: server exited"; tail "$work/server$i.log"; exit 1; }
		sleep 0.005
	done
	t1="$(now)"
	sleep 2
	idle="$(rss "$pid")"
	c0="$(cpu "$pid")"
	s0="$(now)"
	"$work/voicebench" -url "https://127.0.0.1:$port" -talkers "$talkers" -listeners "$listeners" -duration "$duration" >"$work/bench$i.json" 2>"$work/bench$i.err" &
	b=$!
	peak=0
	while kill -0 "$b" 2>/dev/null; do
		r="$(rss "$pid")"; peak="$(awk -v a="$peak" -v b="$r" 'BEGIN{print (b>a)?b:a}')"
		sleep 0.25
	done
	s1="$(now)"; c1="$(cpu "$pid")"
	awk -v i="$i" -v t0="$t0" -v t1="$t1" -v idle="$idle" -v c0="$c0" -v c1="$c1" -v s0="$s0" -v s1="$s1" -v peak="$peak" -v bench="$(cat "$work/bench$i.json")" 'BEGIN{
		cpu=c1-c0; wall=s1-s0
		printf "run=%d startup_ms=%.0f idle_rss_mb=%s cpu_s=%.2f cpu_pct=%.1f peak_rss_mb=%s bench=%s\n", i, (t1-t0)*1000, idle, cpu, 100*cpu/wall, peak, bench }'
	kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=0
done
