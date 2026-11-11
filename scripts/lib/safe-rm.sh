# shellcheck shell=bash
# Checked directory removal for the build scripts, instead of a bare `rm -rf "$x"`.
# Source it: . "$root/scripts/lib/safe-rm.sh"
#
#   safe_rm_dir PATH ROOT   removes the directory PATH, but only if it sits
#                           strictly inside ROOT (an existing directory).
#                           A missing PATH is not an error.
#   safe_mktemp_dir         prints a new scratch directory under $TMPDIR named
#                           mumble-neo.XXXXXX;
#   safe_rm_tmp PATH        removes it, and only a directory of that shape.
#
# Every function refuses, with a message and status 1, and without removing
# anything, when:
#   - an argument is empty or relative;
#   - PATH is a symlink, or not a directory;
#   - PATH, with symlinks resolved, is ROOT itself or lies outside it.
#
# Removal is `find -delete` (no -f): it deletes depth-first, never prompts, and
# fails loudly on anything it can't remove instead of skipping it.

_safe_rm_refuse() { echo "safe-rm: refusing to remove '$1': $2" >&2; return 1; }

# The physical path of an existing directory.
_safe_rm_real() { (cd -P -- "$1" 2>/dev/null && pwd -P); }

safe_rm_dir() {
	local target="${1:-}" root="${2:-}" real_root real_parent
	[ -n "$target" ] || _safe_rm_refuse "$target" "empty path" || return 1
	[ -n "$root" ] || _safe_rm_refuse "$target" "empty root" || return 1
	case "$target" in /*) ;; *) _safe_rm_refuse "$target" "not an absolute path"; return 1 ;; esac
	case "$root" in /*) ;; *) _safe_rm_refuse "$target" "root '$root' is not absolute"; return 1 ;; esac
	[ -e "$target" ] || [ -L "$target" ] || return 0
	[ ! -L "$target" ] || _safe_rm_refuse "$target" "it is a symlink" || return 1
	[ -d "$target" ] || _safe_rm_refuse "$target" "not a directory" || return 1
	real_root="$(_safe_rm_real "$root")" || _safe_rm_refuse "$target" "root '$root' does not exist" || return 1
	[ "$real_root" != / ] || _safe_rm_refuse "$target" "root is /" || return 1
	real_parent="$(_safe_rm_real "$(dirname -- "$target")")" || _safe_rm_refuse "$target" "no parent directory" || return 1
	local real="$real_parent/$(basename -- "$target")"
	case "$(basename -- "$target")" in . | ..) _safe_rm_refuse "$target" "names . or .."; return 1 ;; esac
	case "$real/" in
		"$real_root"/?*/) ;;
		*) _safe_rm_refuse "$target" "not inside $real_root"; return 1 ;;
	esac
	find "$real" -depth -delete
}

safe_mktemp_dir() { mktemp -d "${TMPDIR:-/tmp}/mumble-neo.XXXXXX"; }

safe_rm_tmp() {
	local target="${1:-}"
	case "$(basename -- "$target")" in
		mumble-neo.??????) ;;
		*) _safe_rm_refuse "$target" "not a directory made by safe_mktemp_dir"; return 1 ;;
	esac
	safe_rm_dir "$target" "$(dirname -- "$target")"
}
