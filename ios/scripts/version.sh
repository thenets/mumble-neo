#!/usr/bin/env bash
# The iPhone app's version, as build settings for xcodebuild (the Makefile
# passes them; ios/project.yml holds placeholders). Computed as
# macos/scripts/bundle.sh does it:
#
#   MARKETING_VERSION        NEO_VERSION (make release-build), else the newest
#                            tag, else 0.0.0 (CFBundleShortVersionString)
#   CURRENT_PROJECT_VERSION  NEO_BUILD, else the commit count (CFBundleVersion)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tag="$(cd "$root" && git describe --tags --abbrev=0 2>/dev/null || true)"
short="${NEO_VERSION:-${tag#v}}"
[[ "$short" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || short=0.0.0
build="${NEO_BUILD:-$(cd "$root" && git rev-list --count HEAD 2>/dev/null || echo 0)}"
[[ "$build" =~ ^[0-9]+$ ]] || { echo "version.sh: NEO_BUILD must be a number, not $build" >&2; exit 1; }
echo "MARKETING_VERSION=$short CURRENT_PROJECT_VERSION=$build"
