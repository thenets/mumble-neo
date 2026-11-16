#!/usr/bin/env bash
# Packs neo-unattend.iso, the third CD of the VM, into $NEO_WINVM_CACHE:
#
#   autounattend.xml        Setup finds it at the root of any drive
#   $WinPEDriver$/<drv>/    ARM64 virtio drivers copied from virtio-win.iso;
#                           Setup loads them in WinPE and the installed system
#   neo/firstlogon.ps1      run by the first logon
#   neo/authorized_keys     the host's public key ($NEO_WINVM_KEY.pub)
#   neo/password.txt        neo's password, for the permanent auto-logon
#   neo/OpenSSH-ARM64.msi   Win32-OpenSSH server
#
# Run fetch-iso.sh first.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
. "$NEO_WINVM_DIR/../../scripts/lib/safe-rm.sh"

virtio="$NEO_WINVM_CACHE/virtio-win.iso"
msi="$NEO_WINVM_CACHE/OpenSSH-ARM64.msi"
out="$NEO_WINVM_CACHE/neo-unattend.iso"
[ -f "$virtio" ] && [ -f "$msi" ] || winvm_die "run fetch-iso.sh first"
winvm_ensure_key

stage="$NEO_WINVM_CACHE/unattend-stage"
mnt="$NEO_WINVM_CACHE/virtio-mnt"
safe_rm_dir "$stage" "$NEO_WINVM_CACHE"
mkdir -p "$stage/neo" "$stage/\$WinPEDriver\$" "$mnt"

sed "s|@@PASSWORD@@|$NEO_WINVM_PASSWORD|g" "$NEO_WINVM_DIR/autounattend.xml" > "$stage/autounattend.xml"
cp "$NEO_WINVM_DIR/firstlogon.ps1" "$stage/neo/"
cp "$NEO_WINVM_KEY.pub" "$stage/neo/authorized_keys"
printf '%s' "$NEO_WINVM_PASSWORD" > "$stage/neo/password.txt"
cp "$msi" "$stage/neo/OpenSSH-ARM64.msi"

# The drivers: only the w11 ARM64 builds, copied as plain files.
hdiutil attach -readonly -nobrowse -mountpoint "$mnt" "$virtio" >/dev/null
trap 'hdiutil detach "$mnt" >/dev/null 2>&1 || true' EXIT
for d in NetKVM viogpudo vioserial Balloon viorng vioinput viostor vioscsi; do
	if [ -d "$mnt/$d/w11/ARM64" ]; then
		mkdir -p "$stage/\$WinPEDriver\$/$d"
		cp "$mnt/$d/w11/ARM64/"* "$stage/\$WinPEDriver\$/$d/"
	fi
done
hdiutil detach "$mnt" >/dev/null
trap - EXIT

rm -f "$out"   # makehybrid will not overwrite
hdiutil makehybrid -quiet -iso -joliet -default-volume-name NEOUNATTEND -o "$out" "$stage"
echo "packed $out"
