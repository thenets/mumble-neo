#!/usr/bin/env bash
# The ACME cache between the Go server (autocert, server/internal/certs) and
# the Rust server (core/neo-server/src/acme.rs), in both directions: a data
# directory keeps its ACME account and certificates when it moves from one
# to the other.
#
#   scripts/rust-port/acme-cache-roundtrip.sh
#
#   1. The Rust ACME test gets a certificate from its local mini CA (no
#      network) and copies its cache out; Go's autocert, pointed at a CA
#      that does not exist, must serve that certificate and read the
#      account key (TestACMECacheCrossImpl).
#   2. Go writes a cache with autocert's DirCache in autocert's encoding;
#      the Rust source, never started, must load it and serve it on a real
#      TLS connection (a_cache_written_by_go_is_served).
#
# Everything runs in one scratch directory under $TMPDIR that is removed on
# exit. Honours CARGO_TARGET_DIR and GOCACHE for isolated builds.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"

work="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$work"' EXIT
mkdir "$work/from-rust" "$work/from-go"

echo "acme-cache-roundtrip: Rust issues and caches"
(cd "$root/core" && NEO_ACME_CACHE_OUT="$work/from-rust" \
	cargo test -q -p neo-server --test acme a_certificate_comes_through_tls_alpn_01)
echo "acme-cache-roundtrip: Go (autocert) serves the Rust cache"
(cd "$root/server" && MUMBLE_NEO_ACME_CACHE="$work/from-rust" \
	go test -count=1 -v -run TestACMECacheCrossImpl ./internal/certs/)

echo "acme-cache-roundtrip: Go writes a cache in autocert's encoding"
(cd "$root/server" && MUMBLE_NEO_ACME_WRITE="$work/from-go" \
	go test -count=1 -v -run TestACMECacheCrossImpl ./internal/certs/)
echo "acme-cache-roundtrip: Rust serves the Go cache"
(cd "$root/core" && NEO_ACME_CACHE_IN="$work/from-go" \
	cargo test -q -p neo-server --test acme a_cache_written_by_go_is_served)

echo "acme-cache-roundtrip: ok"
