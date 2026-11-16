#!/usr/bin/env bash
# console-shot.sh <out.png>: captures the VM's UTM window on the HOST (the
# firmware, Windows Setup, anything before SSH works), unlike shot.sh, which
# captures inside Windows. For debugging an install.
#
# Captures only that one window (screencapture -l), never the whole host
# screen. Needs Screen Recording permission for the calling terminal; without
# it the PNG shows only the desktop wallpaper.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -eq 1 ] || winvm_die "usage: console-shot.sh <out.png>"
wid="$(swift - "$NEO_WINVM_NAME" <<'EOF'
import CoreGraphics
let name = CommandLine.arguments[1]
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
for w in list where (w[kCGWindowOwnerName as String] as? String) == "UTM"
    && (w[kCGWindowName as String] as? String) == name {
    print(w[kCGWindowNumber as String]!); break
}
EOF
)"
[ -n "$wid" ] || winvm_die "no on-screen UTM window titled $NEO_WINVM_NAME (is the VM's window open?)"
screencapture -x -o -l "$wid" "$1"
echo "$1"
