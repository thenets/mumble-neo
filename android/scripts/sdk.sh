#!/usr/bin/env bash
# The Android build toolchain, in user space: a JDK (Temurin 21) and the
# Android SDK (cmdline-tools, one platform, one build-tools), under
# ANDROID_TOOLS_DIR (default ~/.local/share/mumble-neo-android), never in the
# repository. Idempotent: what is already there is kept.
#
#   android/scripts/sdk.sh          install what is missing, print the env
#   android/scripts/sdk.sh --env    only print JAVA_HOME / ANDROID_HOME (exit 1 if missing)
#
# A JAVA_HOME or ANDROID_HOME already set (and complete) is used as it is.
# Only what `make android` needs is installed: no emulator, no system
# images, no NDK, no platform-tools (adb: `sdkmanager platform-tools` adds it).
#
# Keep the versions in step with android/app/build.gradle.kts (compileSdk,
# buildToolsVersion).
set -euo pipefail

TOOLS_DIR=${ANDROID_TOOLS_DIR:-$HOME/.local/share/mumble-neo-android}

JDK_VERSION=21.0.13+9
JDK_BASE=https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9
JDK_X64=OpenJDK21U-jdk_x64_linux_hotspot_21.0.13_9.tar.gz
JDK_X64_SHA256=d7f5d5cf865a2902b70ff549b97586a7d3f234e016f041ab447ea740c7d66d1c
JDK_ARM64=OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13_9.tar.gz

CMDLINE_TOOLS_URL=https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip
CMDLINE_TOOLS_SHA1=e025545c62a8e64c7559119566a569fb1dec5f60

SDK_PACKAGES=("platforms;android-37.0" "build-tools;37.0.0")

jdk_ok() { [ -n "${1:-}" ] && [ -x "$1/bin/java" ] && "$1/bin/java" -version 2>&1 | grep -qE 'version "(2[1-9]|[3-9][0-9])'; }
sdk_ok() {
  [ -n "${1:-}" ] || return 1
  local p
  for p in "${SDK_PACKAGES[@]}"; do [ -d "$1/${p//;//}" ] || return 1; done
}

env_only=false
[ "${1:-}" = --env ] && env_only=true

# --- the JDK ---
java_home=""
if jdk_ok "${JAVA_HOME:-}"; then
  java_home=$JAVA_HOME
elif jdk_ok "$TOOLS_DIR/jdk"; then
  java_home=$TOOLS_DIR/jdk
elif ! $env_only; then
  file=$JDK_X64 sum=$JDK_X64_SHA256
  if [ "$(uname -m)" = aarch64 ]; then file=$JDK_ARM64 sum=""; fi
  echo "==> JDK $JDK_VERSION -> $TOOLS_DIR/jdk" >&2
  mkdir -p "$TOOLS_DIR"
  tmp=$(mktemp -d "$TOOLS_DIR/.jdk.XXXXXX")
  curl -fsSL --retry 3 -o "$tmp/jdk.tar.gz" "$JDK_BASE/$file"
  [ -z "$sum" ] || echo "$sum  $tmp/jdk.tar.gz" | sha256sum -c - >&2
  tar -xzf "$tmp/jdk.tar.gz" -C "$tmp"
  rm -rf "$TOOLS_DIR/jdk"
  mv "$tmp"/jdk-* "$TOOLS_DIR/jdk"
  rm -rf "$tmp"
  java_home=$TOOLS_DIR/jdk
fi

# --- the SDK ---
android_home=""
if sdk_ok "${ANDROID_HOME:-}"; then
  android_home=$ANDROID_HOME
elif sdk_ok "${ANDROID_SDK_ROOT:-}"; then
  android_home=$ANDROID_SDK_ROOT
elif sdk_ok "$TOOLS_DIR/sdk"; then
  android_home=$TOOLS_DIR/sdk
elif ! $env_only && [ -n "$java_home" ]; then
  sdk=${ANDROID_HOME:-$TOOLS_DIR/sdk}
  sdkmanager=$sdk/cmdline-tools/latest/bin/sdkmanager
  if [ ! -x "$sdkmanager" ]; then
    echo "==> Android cmdline-tools -> $sdk/cmdline-tools/latest" >&2
    mkdir -p "$sdk/cmdline-tools"
    tmp=$(mktemp -d "$sdk/.cmdline.XXXXXX")
    curl -fsSL --retry 3 -o "$tmp/tools.zip" "$CMDLINE_TOOLS_URL"
    echo "$CMDLINE_TOOLS_SHA1  $tmp/tools.zip" | sha1sum -c - >&2
    if command -v unzip >/dev/null; then
      unzip -q "$tmp/tools.zip" -d "$tmp"
    else
      (cd "$tmp" && "$java_home/bin/jar" xf tools.zip)
      chmod +x "$tmp"/cmdline-tools/bin/*
    fi
    rm -rf "$sdk/cmdline-tools/latest"
    mv "$tmp/cmdline-tools" "$sdk/cmdline-tools/latest"
    rm -rf "$tmp"
  fi
  echo "==> sdkmanager ${SDK_PACKAGES[*]}" >&2
  # Installing the SDK packages means accepting their licences.
  (yes 2>/dev/null || true) | JAVA_HOME=$java_home "$sdkmanager" --sdk_root="$sdk" --licenses >/dev/null
  JAVA_HOME=$java_home "$sdkmanager" --sdk_root="$sdk" --install "${SDK_PACKAGES[@]}" | grep -v '^\[=*' >&2 || true
  sdk_ok "$sdk" || { echo "android: sdkmanager did not install ${SDK_PACKAGES[*]}" >&2; exit 1; }
  android_home=$sdk
fi

if [ -z "$java_home" ] || [ -z "$android_home" ]; then
  echo "android: no JDK 21+ or Android SDK found; run 'make android-sdk' (or set JAVA_HOME and ANDROID_HOME)" >&2
  exit 1
fi
echo "JAVA_HOME=$java_home"
echo "ANDROID_HOME=$android_home"
