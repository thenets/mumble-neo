#!/usr/bin/env bash
# ./gradlew in android/, with JAVA_HOME and ANDROID_HOME from sdk.sh (the
# ones already set, or the user-space install `make android-sdk` made).
#
#   android/scripts/gradle.sh assembleDebug testDebugUnitTest
#
# GRADLE_FLAGS adds flags (CI and the gate pass --no-daemon). Exits 3, with a
# message, when there is no toolchain: `make android-sdk` installs it.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if ! env_out=$("$here/scripts/sdk.sh" --env); then
  exit 3
fi
while IFS='=' read -r k v; do
  case "$k" in JAVA_HOME | ANDROID_HOME) export "$k=$v" ;; esac
done <<<"$env_out"
cd "$here"
# shellcheck disable=SC2086 # GRADLE_FLAGS is a list of flags
exec ./gradlew --console=plain ${GRADLE_FLAGS:-} "$@"
