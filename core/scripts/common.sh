# shellcheck shell=bash

core_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# Used by the scripts that package artifacts or check the license baseline.
# shellcheck disable=SC2034
root="$(dirname "$core_dir")"
export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"

require_workspace() {
	if [ ! -f "$core_dir/Cargo.toml" ] || [ ! -f "$core_dir/Cargo.lock" ]; then
		echo 'The Rust core requires core/Cargo.toml and core/Cargo.lock.' >&2
		return 1
	fi
}
