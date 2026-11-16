#!/usr/bin/env bash
# stop.sh: shuts the VM down cleanly (tart stop sends an ACPI power-off and
# waits up to 30 s before forcing it).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

if linuxvm_running; then
	tart stop --timeout 60 "$NEO_LINUXVM_NAME"
	echo "stopped $NEO_LINUXVM_NAME"
else
	echo "$NEO_LINUXVM_NAME is not running"
fi
