#!/usr/bin/env bash
# Provision the Android build toolchain in user space. Prefer a suitable
# JAVA_HOME and ANDROID_HOME/ANDROID_SDK_ROOT, then ANDROID_TOOLS_DIR. The
# pinned JDK and SDK bootstrap archives are Linux binaries.
#
#   android/scripts/sdk.sh          install missing tools and print the env
#   android/scripts/sdk.sh --env    print the env only if all tools exist
#
# Requires rustup for the pinned Rust toolchain and two Android targets.
# Emulator images and platform-tools are installed separately for device tests.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"

TOOLS_DIR=${ANDROID_TOOLS_DIR:-$HOME/.local/share/mumble-neo-android}

JDK_VERSION=21.0.13+9
JDK_BASE=https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9
JDK_X64=OpenJDK21U-jdk_x64_linux_hotspot_21.0.13_9.tar.gz
JDK_X64_SHA256=d7f5d5cf865a2902b70ff549b97586a7d3f234e016f041ab447ea740c7d66d1c
JDK_ARM64=OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.13_9.tar.gz

CMDLINE_TOOLS_URL=https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip
CMDLINE_TOOLS_SHA1=e025545c62a8e64c7559119566a569fb1dec5f60

# Keep these in step with app/build.gradle.kts and scripts/native.sh.
SDK_PACKAGES=("platforms;android-37.0" "build-tools;37.0.0")
NDK_VERSION=28.2.13676358
RUST_VERSION=1.98.0
RUST_TARGETS=(aarch64-linux-android x86_64-linux-android)

jdk_ok() { [ -n "${1:-}" ] && [ -x "$1/bin/java" ] && grep -qE 'version "(2[1-9]|[3-9][0-9])' <<<"$("$1/bin/java" -version 2>&1)"; }

ndk_path() {
  printf '%s\n' "${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-$1/ndk/$NDK_VERSION}}"
}

ndk_ok() {
  [ -f "$1/source.properties" ] &&
    grep -qE "^Pkg.Revision *= *${NDK_VERSION//./\\.}$" "$1/source.properties"
}

sdk_ok() {
  [ -n "${1:-}" ] || return 1
  local package
  for package in "${SDK_PACKAGES[@]}"; do
    [ -d "$1/${package//;//}" ] || return 1
  done
  ndk_ok "$(ndk_path "$1")"
}

env_only=false
[ "${1:-}" = --env ] && env_only=true
host_os=$(uname -s)

require_linux_bootstrap() {
  if [ "$host_os" != Linux ]; then
    echo 'android: install a host JDK 21+ and Android SDK with the pinned packages (docs/android.md), then set JAVA_HOME and ANDROID_HOME.' >&2
    exit 1
  fi
}

java_home=""
if jdk_ok "${JAVA_HOME:-}"; then
  java_home=$JAVA_HOME
elif jdk_ok "$TOOLS_DIR/jdk"; then
  java_home=$TOOLS_DIR/jdk
elif ! $env_only; then
  require_linux_bootstrap
  file=$JDK_X64 sum=$JDK_X64_SHA256
  if [ "$(uname -m)" = aarch64 ]; then file=$JDK_ARM64 sum=""; fi
  echo "==> JDK $JDK_VERSION -> $TOOLS_DIR/jdk" >&2
  mkdir -p "$TOOLS_DIR"
  tools="$(cd "$TOOLS_DIR" && pwd -P)"
  tmp="$(safe_mktemp_dir)"
  trap 'safe_rm_tmp "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/jdk.tar.gz" "$JDK_BASE/$file"
  [ -z "$sum" ] || printf '%s  %s\n' "$sum" "$tmp/jdk.tar.gz" | sha256sum -c - >&2
  tar -xzf "$tmp/jdk.tar.gz" -C "$tmp"
  safe_rm_dir "$tools/jdk" "$tools"
  mv "$tmp"/jdk-* "$tools/jdk"
  safe_rm_tmp "$tmp"
  trap - EXIT
  java_home=$TOOLS_DIR/jdk
fi

android_home=""
if sdk_ok "${ANDROID_HOME:-}"; then
  android_home=$ANDROID_HOME
elif sdk_ok "${ANDROID_SDK_ROOT:-}"; then
  android_home=$ANDROID_SDK_ROOT
elif sdk_ok "$TOOLS_DIR/sdk"; then
  android_home=$TOOLS_DIR/sdk
elif ! $env_only && [ -n "$java_home" ]; then
  require_linux_bootstrap
  sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$TOOLS_DIR/sdk}}
  mkdir -p "$sdk"
  sdk="$(cd "$sdk" && pwd -P)"
  sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
  if [ ! -x "$sdkmanager" ]; then
    echo "==> Android cmdline-tools -> $sdk/cmdline-tools/latest" >&2
    mkdir -p "$sdk/cmdline-tools"
    tmp="$(safe_mktemp_dir)"
    trap 'safe_rm_tmp "$tmp"' EXIT
    curl -fsSL --retry 3 -o "$tmp/tools.zip" "$CMDLINE_TOOLS_URL"
    printf '%s  %s\n' "$CMDLINE_TOOLS_SHA1" "$tmp/tools.zip" | sha1sum -c - >&2
    if command -v unzip >/dev/null; then
      unzip -q "$tmp/tools.zip" -d "$tmp"
    else
      (cd "$tmp" && "$java_home/bin/jar" xf tools.zip)
      chmod +x "$tmp"/cmdline-tools/bin/*
    fi
    safe_rm_dir "$sdk/cmdline-tools/latest" "$sdk"
    mv "$tmp/cmdline-tools" "$sdk/cmdline-tools/latest"
    safe_rm_tmp "$tmp"
    trap - EXIT
  fi

  install_packages=()
  for package in "${SDK_PACKAGES[@]}"; do
    if [ ! -d "$sdk/${package//;//}" ]; then install_packages+=("$package"); fi
  done
  ndk="$(ndk_path "$sdk")"
  if ! ndk_ok "$ndk"; then
    if [ "$ndk" != "$sdk/ndk/$NDK_VERSION" ]; then
      echo "android: expected NDK $NDK_VERSION at the configured ANDROID_NDK_HOME / ANDROID_NDK_ROOT" >&2
      exit 1
    fi
    install_packages+=("ndk;$NDK_VERSION")
  fi
  if [ "${#install_packages[@]}" -gt 0 ]; then
    echo "==> sdkmanager ${install_packages[*]}" >&2
    # Installing the SDK packages means accepting their licences.
    (yes 2>/dev/null || true) | JAVA_HOME=$java_home "$sdkmanager" --sdk_root="$sdk" --licenses >/dev/null
    JAVA_HOME=$java_home "$sdkmanager" --sdk_root="$sdk" --install "${install_packages[@]}" >&2
  fi
  sdk_ok "$sdk" || { echo "android: SDK packages or pinned NDK are missing" >&2; exit 1; }
  android_home=$sdk
fi

if [ -z "$java_home" ] || [ -z "$android_home" ]; then
  echo "android: missing JDK 21+, Android SDK, or NDK $NDK_VERSION (run 'make android-sdk' or set JAVA_HOME and ANDROID_HOME)" >&2
  exit 1
fi

export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
if ! command -v rustup >/dev/null; then
  echo "android: install rustup to provision Rust $RUST_VERSION and the Android targets" >&2
  exit 1
fi

rust_ok() {
  local installed target
  installed="$(rustup target list --toolchain "$RUST_VERSION" --installed 2>/dev/null)" || return 1
  for target in "${RUST_TARGETS[@]}"; do
    grep -Fxq "$target" <<<"$installed" || return 1
  done
}
if ! rust_ok; then
  if $env_only; then
    echo "android: missing Rust $RUST_VERSION or Android targets (run 'make android-sdk')" >&2
    exit 1
  fi
  echo "==> Rust $RUST_VERSION: ${RUST_TARGETS[*]}" >&2
  rustup toolchain install --profile minimal "$RUST_VERSION" \
    --target "${RUST_TARGETS[0]}" --target "${RUST_TARGETS[1]}" >&2
  rust_ok
fi

echo "JAVA_HOME=$java_home"
echo "ANDROID_HOME=$android_home"
