#!/usr/bin/env bash
# Validate the actual signed archive, including shared libraries brought in by AARs.
set -euo pipefail
apk=${1:?provide a release APK}
env_out=$("$(dirname "$0")/sdk.sh" --env)
while IFS='=' read -r name value; do
	case "$name" in JAVA_HOME|ANDROID_HOME) export "$name=$value" ;; esac
done <<< "$env_out"
tools="$ANDROID_HOME/build-tools/37.0.0"
"$tools/apksigner" verify "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
python3 - "$apk" <<'PY'
from pathlib import PurePosixPath
from struct import unpack_from
from sys import argv
from zipfile import ZipFile

# Both supported architectures are little-endian ELF64.
abis = {"arm64-v8a": 183, "x86_64": 62}
required = {f"lib/{abi}/{lib}.so" for abi in abis for lib in ("libneo_android", "libneomedia")}
with ZipFile(argv[1]) as apk:
    missing = required.difference(apk.namelist())
    if missing:
        raise SystemExit(f"Missing native libraries: {sorted(missing)}")
    for entry in apk.namelist():
        if entry.endswith(".dex"):
            data = apk.read(entry)
            for hook in (b"NEO_TEST_", b"neo.fake", b"neo.screen", b"neotest ", b"fake.neo.local"):
                if hook in data:
                    raise SystemExit(f"Debug hook in {entry}: {hook!r}")
        if entry.startswith("lib/") and entry.endswith(".so"):
            abi = PurePosixPath(entry).parts[1]
            data = apk.read(entry)
            if data[:6] != b"\x7fELF\x02\x01" or abis.get(abi) != unpack_from("<H", data, 18)[0]:
                raise SystemExit(f"Unexpected ABI in {entry}")
            offset = unpack_from("<Q", data, 32)[0]
            stride, count = unpack_from("<HH", data, 54)
            for i in range(count):
                pos = offset + i * stride
                if unpack_from("<I", data, pos)[0] == 1 and unpack_from("<Q", data, pos + 48)[0] < 16384:
                    raise SystemExit(f"Load segment in {entry} lacks 16 KiB alignment")
    report = apk.read("assets/THIRD_PARTY_NOTICES.txt")
    for name in (b"libvpx", b"Opus", b"RNNoise", b"rustls-platform-verifier-android",
                 b"crates.io/crates/jni/", b"com.google.protobuf"):
        if name not in report:
            raise SystemExit(f"Missing notices for {name!r}")
print("Verified APK signature, 64-bit ABIs, 16 KiB alignment, notices and absence of debug hooks.")
PY
