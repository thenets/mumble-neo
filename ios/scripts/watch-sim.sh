#!/usr/bin/env bash
set -euo pipefail
name="${WATCH_SIM:-mumble-neo-watch}"
id="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
print(next((device["udid"] for runtime, devices in json.load(sys.stdin)["devices"].items()
            if ".watchOS-" in runtime for device in devices if device["name"] == sys.argv[1]), ""))
' "$name")"
if [[ -z "$id" ]]; then
    pair="$(xcrun simctl list runtimes available -j | python3 -c '
import json, sys
runtimes = [r for r in json.load(sys.stdin)["runtimes"] if r["name"].startswith("watchOS ")]
if not runtimes:
    sys.exit("Install a watchOS simulator runtime in Xcode.")
runtime = max(runtimes, key=lambda r: tuple(map(int, r["version"].split("."))))
print(runtime["identifier"], runtime["supportedDeviceTypes"][0]["identifier"])
')"
    read -r runtime type <<< "$pair"
    id="$(xcrun simctl create "$name" "$type" "$runtime")"
fi
if [[ ${1:-} == --boot ]]; then
    xcrun simctl bootstatus "$id" -b >&2
fi
echo "$id"
