#!/usr/bin/env bash
# The database round trip between the Go store (server/internal/store/sqlite)
# and the Rust store (core/neo-server/src/store.rs): each writes, the other
# reopens, in both directions, and they must read the same thing and write
# the same rows.
#
#   scripts/rust-port/store-roundtrip.sh
#
#   NEO_ROUNDTRIP_KEEP=DIR   copy the dumps and the log to DIR (evidence)
#
# The operations are server/internal/store/sqlite/crossimpl_test.go and
# core/neo-server/tests/cross_impl.rs (seed, mutate, dump, open-fails);
# scripts/rust-port/store-raw.mjs reads the rows through a third SQLite
# (node:sqlite). What is checked:
#
#   1. Go seeds, Go and Rust read it the same; Rust mutates it, Go mutates a
#      copy: both read the same from each, and the rows are identical. Then
#      the same with Rust seeding. The seeds and the results of both
#      directions are identical too (but for the random server id).
#   2. Every Go fixture (schema 1 to 7) upgraded by Go and by Rust: each
#      reads the other's upgrade the same, and the rows are identical.
#   3. A database newer than the binaries is refused by both, unchanged.
#   4. A migration that fails (an index in the way of 0007's, or of 0006's
#      in an upgrade from schema 4): the open fails, the failed migration
#      leaves no trace and the ones before it stay committed, as in Go;
#      once the obstacle is gone the open retries and finishes, and both
#      read the result the same.
#
# Everything runs in one scratch directory that is removed on exit; nothing
# listens on a port.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
here="$root/scripts/rust-port"
fixtures="$root/server/internal/store/sqlite/testdata/storage"
keep="${NEO_ROUNDTRIP_KEEP:-}"

work="$(safe_mktemp_dir)"
cleanup() {
	local status=$?
	if [ -n "$keep" ]; then
		mkdir -p "$keep"
		(cd "$work" && find . -name '*.txt' -o -name '*.log' | while read -r f; do
			mkdir -p "$keep/$(dirname "$f")" && cp "$f" "$keep/$f"
		done) || true
	fi
	safe_rm_tmp "$work"
	exit "$status"
}
trap cleanup EXIT
log="$work/run.log"

echo "store-roundtrip: building the Go and Rust store tests"
(cd "$root/server" && go test -c -o "$work/gostore.test" ./internal/store/sqlite) >>"$log" 2>&1 \
	|| { tail -40 "$log"; exit 2; }
(cd "$root/core" && cargo test -q -p neo-server --test cross_impl --no-run) >>"$log" 2>&1 \
	|| { tail -40 "$log"; exit 2; }

# x IMPL OP DB [OUT] [WANT]: one operation of one implementation.
x() {
	local impl="$1" op="$2" db="$3" out="${4:-}" want="${5:-}" rc=0
	echo "== $impl $op $db" >>"$log"
	case "$impl" in
		go) NEO_XIMPL_OP="$op" NEO_XIMPL_DB="$db" NEO_XIMPL_OUT="$out" NEO_XIMPL_WANT="$want" \
			"$work/gostore.test" -test.run '^TestCrossImpl$' -test.count=1 -test.v >>"$log" 2>&1 || rc=$? ;;
		rust) (cd "$root/core" && NEO_XIMPL_OP="$op" NEO_XIMPL_DB="$db" NEO_XIMPL_OUT="$out" NEO_XIMPL_WANT="$want" \
			cargo test -q -p neo-server --test cross_impl -- --exact cross_impl --nocapture) >>"$log" 2>&1 || rc=$? ;;
	esac
	if [ "$rc" != 0 ]; then
		echo "store-roundtrip: $impl $op $db failed (exit $rc); log:" >&2
		tail -40 "$log" >&2
		exit 1
	fi
}

raw() { node "$here/store-raw.mjs" dump "$1"; }
sql() { node "$here/store-raw.mjs" exec "$1" "$2"; }
copydb() {
	cp "$1" "$2"
	local s
	for s in -wal -shm; do if [ -e "$1$s" ]; then cp "$1$s" "$2$s"; fi; done
}
ns_now() { echo "$(date +%s)000000000"; }

fails=0
same() { # what FILE FILE...
	local what="$1" a="$2" f
	shift 2
	for f in "$@"; do
		if ! cmp -s "$a" "$f"; then
			echo "FAIL $what"
			diff -u "$a" "$f" | head -40 || true
			fails=$((fails + 1))
			return 0
		fi
	done
	echo "ok   $what"
}
# The server id is random per fresh database.
no_server_id() { grep -v 7365727665725f6964 "$1" >"$2"; }

# --- 1. seed and mutate, each direction ---------------------------------------
roundtrip() { # FIRST SECOND
	local first="$1" second="$2" d="$work/$1-first"
	mkdir -p "$d"
	x "$first" seed "$d/a.db"
	copydb "$d/a.db" "$d/b.db"
	x go dump "$d/a.db" "$d/seed.go.txt"
	x rust dump "$d/a.db" "$d/seed.rust.txt"
	raw "$d/a.db" >"$d/seed.raw.txt"
	same "$first seeds: Go and Rust read the same" "$d/seed.go.txt" "$d/seed.rust.txt"
	x "$second" mutate "$d/a.db"
	x "$first" mutate "$d/b.db"
	x go dump "$d/a.db" "$d/a.go.txt"
	x rust dump "$d/a.db" "$d/a.rust.txt"
	x go dump "$d/b.db" "$d/b.go.txt"
	x rust dump "$d/b.db" "$d/b.rust.txt"
	same "$first seeds, $second mutates: both read what $first's own mutate gives" \
		"$d/b.go.txt" "$d/b.rust.txt" "$d/a.go.txt" "$d/a.rust.txt"
	raw "$d/a.db" >"$d/a.raw.txt"
	raw "$d/b.db" >"$d/b.raw.txt"
	same "$first seeds: $second's mutate writes the same rows as $first's" "$d/b.raw.txt" "$d/a.raw.txt"
}
roundtrip go rust
roundtrip rust go
for f in seed.go a.go seed.raw a.raw; do
	no_server_id "$work/go-first/$f.txt" "$work/go-first/$f.noid.txt"
	no_server_id "$work/rust-first/$f.txt" "$work/rust-first/$f.noid.txt"
done
same "a Go seed and a Rust seed read the same" "$work/go-first/seed.go.noid.txt" "$work/rust-first/seed.go.noid.txt"
same "a Go seed and a Rust seed are the same rows" "$work/go-first/seed.raw.noid.txt" "$work/rust-first/seed.raw.noid.txt"
same "both directions end the same (read)" "$work/go-first/a.go.noid.txt" "$work/rust-first/a.go.noid.txt"
same "both directions end the same (rows)" "$work/go-first/a.raw.noid.txt" "$work/rust-first/a.raw.noid.txt"

# --- 2. upgrades of the Go fixtures ---------------------------------------------
d="$work/upgrade"
mkdir -p "$d"
for v in 1 2 3 4 5 6 7; do
	copydb "$fixtures/v$v/neo.db" "$d/v$v.go.db"
	copydb "$fixtures/v$v/neo.db" "$d/v$v.rust.db"
	lo="$(ns_now)"
	x go dump "$d/v$v.go.db" "$d/v$v.go-by-go.txt"
	x rust dump "$d/v$v.rust.db" "$d/v$v.rust-by-rust.txt"
	hi="$(($(date +%s) + 1))000000000"
	x rust dump "$d/v$v.go.db" "$d/v$v.go-by-rust.txt"
	x go dump "$d/v$v.rust.db" "$d/v$v.rust-by-go.txt"
	same "schema $v upgraded by Go: Rust reads it the same" "$d/v$v.go-by-go.txt" "$d/v$v.go-by-rust.txt"
	same "schema $v upgraded by Rust: Go reads it the same" "$d/v$v.rust-by-rust.txt" "$d/v$v.rust-by-go.txt"
	NEO_RAW_NOW="$lo,$hi" raw "$d/v$v.go.db" >"$d/v$v.go.raw.txt"
	NEO_RAW_NOW="$lo,$hi" raw "$d/v$v.rust.db" >"$d/v$v.rust.raw.txt"
	same "schema $v upgraded by Go and by Rust: the same rows" "$d/v$v.go.raw.txt" "$d/v$v.rust.raw.txt"
done

# --- 3. a newer schema ----------------------------------------------------------
d="$work/newer"
mkdir -p "$d"
copydb "$work/go-first/a.db" "$d/newer.db"
sql "$d/newer.db" "UPDATE meta SET value='8' WHERE key='schema_version'; CREATE TABLE future_feature(x INTEGER);"
raw "$d/newer.db" >"$d/before.raw.txt"
x go open-fails "$d/newer.db" "" "newer than this server"
x rust open-fails "$d/newer.db" "" "newer than this server"
raw "$d/newer.db" >"$d/after.raw.txt"
same "schema 8 is refused by Go and Rust and left as it was" "$d/before.raw.txt" "$d/after.raw.txt"

# --- 4. a migration that fails, then a retry ------------------------------------
d="$work/failed-migration"
mkdir -p "$d"
# from VERSION, OBSTACLE (an index named like one the migration creates), the
# migration that fails, the version it must stay at.
fail_case() {
	local from="$1" obstacle="$2" migration="$3" stays="$4" impl lo hi
	for impl in go rust; do
		local db="$d/v$from.$impl.db"
		copydb "$fixtures/v$from/neo.db" "$db"
		sql "$db" "CREATE INDEX $obstacle ON blobs(created);"
	done
	lo="$(ns_now)"
	for impl in go rust; do
		local db="$d/v$from.$impl.db"
		if [ "$stays" = "$from" ]; then raw "$db" >"$d/v$from.$impl.before.raw.txt"; fi
		x "$impl" open-fails "$db" "" "migration $migration"
		NEO_RAW_NOW="$lo,9223372036854775807" raw "$db" >"$d/v$from.$impl.failed.raw.txt"
		if [ "$stays" = "$from" ]; then
			same "$impl: $migration fails from schema $from and leaves no trace" \
				"$d/v$from.$impl.before.raw.txt" "$d/v$from.$impl.failed.raw.txt"
		fi
		if grep -q "text:$(printf '%s' schema_version | od -An -tx1 | tr -d ' \n') text:$(printf '%s' "$stays" | od -An -tx1 | tr -d ' \n')\$" \
			"$d/v$from.$impl.failed.raw.txt"; then
			echo "ok   $impl: from schema $from the failed open stays at schema $stays"
		else
			echo "FAIL $impl: from schema $from the failed open is not at schema $stays"
			fails=$((fails + 1))
		fi
	done
	same "a failed $migration from schema $from leaves Go's and Rust's databases the same" \
		"$d/v$from.go.failed.raw.txt" "$d/v$from.rust.failed.raw.txt"
	for impl in go rust; do
		local db="$d/v$from.$impl.db"
		sql "$db" "DROP INDEX $obstacle;"
		x "$impl" dump "$db" "$d/v$from.$impl.retried.txt"
	done
	hi="$(($(date +%s) + 1))000000000"
	x rust dump "$d/v$from.go.db" "$d/v$from.go.retried-by-rust.txt"
	x go dump "$d/v$from.rust.db" "$d/v$from.rust.retried-by-go.txt"
	same "the retry from schema $from finishes, and both read each other's" \
		"$d/v$from.go.retried.txt" "$d/v$from.go.retried-by-rust.txt"
	same "the retry from schema $from by Rust reads the same in Go" \
		"$d/v$from.rust.retried.txt" "$d/v$from.rust.retried-by-go.txt"
	for impl in go rust; do
		NEO_RAW_NOW="$lo,$hi" raw "$d/v$from.$impl.db" >"$d/v$from.$impl.retried.raw.txt"
	done
	same "the retried upgrade from schema $from: the same rows from Go and Rust" \
		"$d/v$from.go.retried.raw.txt" "$d/v$from.rust.retried.raw.txt"
	if grep -q '^schema 7$' "$d/v$from.go.retried.txt" && grep -q '^schema 7$' "$d/v$from.rust.retried.txt"; then
		echo "ok   the retry from schema $from reaches schema 7"
	else
		echo "FAIL the retry from schema $from did not reach schema 7"
		fails=$((fails + 1))
	fi
}
fail_case 6 blobs_pending 0007_blob_pending.sql 6
fail_case 4 users_last_used 0006_user_last_used.sql 5

if [ "$fails" != 0 ]; then
	echo "store-roundtrip: $fails check(s) failed"
	exit 1
fi
echo "store-roundtrip: all checks passed"
