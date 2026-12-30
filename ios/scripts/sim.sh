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
#   ios/scripts/sim.sh --pick [RUNTIMES.json]
#                               the runtime and device type it would create
#                               (from `xcrun simctl list runtimes available -j`,
#                               or that saved output), creating nothing
#
# The runtime is the newest general iOS one: a device-specific runtime (an
# identifier like iOS-27-2-iPhone19-4) runs one device model only. The device
# type is one that runtime lists as supported.
set -euo pipefail

name="${IOS_SIM:-mumble-neo-ios}"
udid() { xcrun simctl list devices available | sed -nE "s/^ +$name \(([0-9A-F-]+)\) .*/\1/p" | head -1; }

# Prints "RUNTIME DEVICE-TYPE" from runtimes JSON on stdin.
pick() {
	python3 -c '
import json, re, sys
runtimes = [r for r in json.load(sys.stdin)["runtimes"]
            if r.get("isAvailable", True) and r["name"].startswith("iOS ")]
general = [r for r in runtimes if re.search(r"\.SimRuntime\.iOS-[0-9]+(-[0-9]+)*$", r["identifier"])]
runtimes = general or runtimes
if not runtimes:
    sys.exit("sim.sh: no iOS simulator runtime (xcodebuild -downloadPlatform iOS)")
runtime = max(runtimes, key=lambda r: tuple(map(int, r["version"].split("."))))
phones = [t for t in runtime.get("supportedDeviceTypes", []) if t["name"].startswith("iPhone")]
pro = [t for t in phones if re.fullmatch(r"iPhone [0-9]+ Pro", t["name"])]
if pro:
    kind = max(pro, key=lambda t: int(t["name"].split()[1]))
elif phones:
    kind = phones[-1]
else:
    sys.exit("sim.sh: " + runtime["identifier"] + " supports no iPhone")
print(runtime["identifier"], kind["identifier"])
'
}

if [ "${1:-}" = --pick ]; then
	if [ -n "${2:-}" ]; then pick < "$2"; else xcrun simctl list runtimes available -j | pick; fi
	exit
fi

id="$(udid)"
if [ -z "$id" ]; then
	pair="$(xcrun simctl list runtimes available -j | pick)"
	read -r runtime type <<< "$pair"
	echo "sim.sh: creating the simulator $name ($type, $runtime)" >&2
	id="$(xcrun simctl create "$name" "$type" "$runtime")"
fi
if [ "${1:-}" = --boot ]; then
	xcrun simctl bootstatus "$id" -b >/dev/null
fi
echo "$id"
