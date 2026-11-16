#!/usr/bin/env bash
# The .NET toolchain check, now dotnet/scripts/toolchain.sh (shared by the
# Windows and Linux clients); kept so older callers still work.
exec "$(dirname "${BASH_SOURCE[0]}")/../../dotnet/scripts/toolchain.sh" "$@"
