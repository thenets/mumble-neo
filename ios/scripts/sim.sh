#!/usr/bin/env bash
# The simulator the iPhone app runs and tests on (make ios-run, ios-test,
# ios-e2e, which also uses a second one named $IOS_SIM-2):
# prints the UDID of the device named $IOS_SIM (default mumble-neo-ios),
# creating it first when there is none: the newest iPhone Pro device type on
# the newest iOS runtime Xcode has. Each lane of parallel work can name its
# own (IOS_SIM=mumble-neo-ios-2 make ios-test).
#
#   ios/scripts/sim.sh          the UDID
#   ios/scripts/sim.sh --boot   the UDID, after booting it (and waiting until it is up)
set -euo pipefail

name="${IOS_SIM:-mumble-neo-ios}"
udid() { xcrun simctl list devices available | sed -nE "s/^ +$name \(([0-9A-F-]+)\) .*/\1/p" | head -1; }

id="$(udid)"
if [ -z "$id" ]; then
	runtime="$(xcrun simctl list runtimes available | awk '/^iOS / { id = $NF } END { print id }')"
	[ -n "$runtime" ] || { echo "sim.sh: no iOS simulator runtime (xcodebuild -downloadPlatform iOS)" >&2; exit 1; }
	type="$(xcrun simctl list devicetypes | sed -nE 's/^iPhone ([0-9]+) Pro \((com\.apple\.[^)]+)\)$/\1 \2/p' | sort -n | tail -1 | cut -d' ' -f2)"
	[ -n "$type" ] || type="$(xcrun simctl list devicetypes | sed -nE 's/^iPhone.*\((com\.apple\.[^)]+)\)$/\1/p' | tail -1)"
	echo "sim.sh: creating the simulator $name ($type, $runtime)" >&2
	id="$(xcrun simctl create "$name" "$type" "$runtime")"
fi
if [ "${1:-}" = --boot ]; then
	xcrun simctl bootstatus "$id" -b >/dev/null
fi
echo "$id"
