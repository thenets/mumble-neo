#!/usr/bin/env bash
# Print the path of a protoc-gen-swift built from exactly the swift-protobuf
# release macos/Package.resolved pins, so the Swift code `make proto-swift`
# generates always matches the SwiftProtobuf runtime the app compiles against.
#
# The first run clones that tag into .tools/ at the repository root, checks
# that it is the pinned revision, and runs
# `swift build -c release --product protoc-gen-swift` there (a minute or two);
# later runs reuse .tools/protoc-gen-swift-<version>/protoc-gen-swift. Needs a
# Swift toolchain (Xcode or the Command Line Tools). Progress goes to stderr;
# stdout is only the path.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
resolved="$root/macos/Package.resolved"
[ -f "$resolved" ] || { echo "protoc-gen-swift.sh: no $resolved" >&2; exit 1; }
command -v swift >/dev/null 2>&1 || { echo "protoc-gen-swift.sh: no swift toolchain (install Xcode)" >&2; exit 1; }

read -r version revision url < <(python3 -I - "$resolved" <<'EOF'
import json, sys
pins = json.load(open(sys.argv[1])).get("pins", [])
for p in pins:
    if p.get("identity") == "swift-protobuf":
        s = p["state"]
        print(s["version"], s["revision"], p["location"])
        break
else:
    sys.exit("protoc-gen-swift.sh: Package.resolved pins no swift-protobuf")
EOF
)

dir="$root/.tools/protoc-gen-swift-$version"
bin="$dir/protoc-gen-swift"
if [ -x "$bin" ] && [ "$("$bin" --version 2>/dev/null)" = "protoc-gen-swift $version" ]; then
	echo "$bin"
	exit 0
fi

src="$root/.tools/swift-protobuf-$version"
mkdir -p "$root/.tools"
safe_rm_dir "$src" "$root/.tools"
echo "protoc-gen-swift.sh: building protoc-gen-swift $version (swift-protobuf $revision) into ${dir#"$root"/}" >&2
git -c advice.detachedHead=false clone -q --depth 1 --branch "$version" "$url" "$src" >&2
got="$(git -C "$src" rev-parse HEAD)"
[ "$got" = "$revision" ] || { echo "protoc-gen-swift.sh: tag $version is $got, Package.resolved pins $revision" >&2; exit 1; }
(cd "$src" && swift build -c release --product protoc-gen-swift >&2)
mkdir -p "$dir"
cp "$(cd "$src" && swift build -c release --show-bin-path)/protoc-gen-swift" "$bin"
safe_rm_dir "$src" "$root/.tools"
"$bin" --version >&2
echo "$bin"
