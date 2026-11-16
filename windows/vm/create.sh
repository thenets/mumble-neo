#!/usr/bin/env bash
# Creates the Windows 11 ARM64 test VM in UTM, installs Windows unattended,
# waits for SSH and provisions it. From zero:
#
#   windows/vm/fetch-iso.sh && windows/vm/create.sh
#
# The VM: QEMU backend, aarch64 "virt" with HVF, 8 GB RAM, 6 cores, UEFI,
# TPM 2.0, a 100 GB NVMe disk (sparse qcow2), a virtio-net NIC with a fixed MAC
# on UTM's "shared" (vmnet NAT) network, a virtio-ramfb display, an Intel HDA
# sound card (QEMU intel-hda; UTM adds the hda-duplex codec, so Windows' inbox
# HD Audio driver shows a "Speakers" and a "Line In" endpoint, which the WASAPI
# tests of Neo.Platform.Tests open), and three USB CD drives: the Windows ISO,
# neo-unattend.iso, virtio-win.iso.
#
# It is made through UTM's AppleScript interface; what AppleScript cannot set
# (TPM, RTC in local time, the sound card) is then written into the bundle's config.plist and
# reloaded. If AppleScript cannot create VMs at all, --bundle writes a whole
# .utm bundle instead and opens it with UTM (ISOs as fixed CD images).
#
# Options:
#   --no-provision  stop once SSH answers
#   --bundle        skip AppleScript, write the .utm bundle by hand
#   --replace       delete an existing VM of that name first (its disk too!)
#
# Progress goes to stdout; the install takes 20-40 minutes.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

provision=1 mode=applescript replace=0
for a in "$@"; do
	case "$a" in
		--no-provision) provision=0 ;;
		--bundle) mode=bundle ;;
		--replace) replace=1 ;;
		*) winvm_die "unknown option $a" ;;
	esac
done

win_iso="$NEO_WINVM_CACHE/win11-arm64.iso"
virtio_iso="$NEO_WINVM_CACHE/virtio-win.iso"
unattend_iso="$NEO_WINVM_CACHE/neo-unattend.iso"
[ -f "$win_iso" ] && [ -f "$virtio_iso" ] || winvm_die "run fetch-iso.sh first"
"$NEO_WINVM_DIR/make-unattend-iso.sh"

UTM_DOCS="$HOME/Library/Containers/com.utmapp.UTM/Data/Documents"
MEM_MB=8192 CORES=6 DISK_MB=102400

# A freshly installed or updated UTM opens a "What's New" sheet on launch.
# While it is up, AppleScript "start" hangs, and UTM 5.0.7 crashed (SwiftUI)
# opening the VM window behind it, killing the install. Mark the notes as read
# before UTM starts.
utm_prefs="$HOME/Library/Containers/com.utmapp.UTM/Data/Library/Preferences/com.utmapp.UTM.plist"
utm_ver="$(defaults read /Applications/UTM.app/Contents/Info.plist CFBundleShortVersionString)"
if [ "$(defaults read "$utm_prefs" ReleaseNotesLastVersion 2>/dev/null)" != "$utm_ver" ]; then
	if pgrep -qf /Applications/UTM.app/Contents/MacOS/UTM; then
		osascript -e 'tell application "UTM" to quit' || true
		sleep 3
	fi
	defaults write "$utm_prefs" ReleaseNotesLastVersion -string "$utm_ver"
fi
open -ga UTM
for _ in $(seq 30); do winvm_utm 'get UTM version' >/dev/null 2>&1 && break; sleep 1; done

if winvm_utm "exists virtual machine \"$NEO_WINVM_NAME\"" | grep -q true; then
	[ "$replace" = 1 ] || winvm_die "VM $NEO_WINVM_NAME already exists (--replace deletes it, disk included)"
	winvm_utm "stop virtual machine \"$NEO_WINVM_NAME\" by force" >/dev/null 2>&1 || true
	sleep 3
	winvm_utm "delete virtual machine \"$NEO_WINVM_NAME\""
fi

create_applescript() {
	osascript - "$NEO_WINVM_NAME" "$win_iso" "$unattend_iso" "$virtio_iso" "$NEO_WINVM_MAC" "$MEM_MB" "$CORES" "$DISK_MB" <<-'EOF'
	on run argv
		set {vmName, winIso, unIso, vioIso, mac, mem, cores, disk} to argv
		tell application "UTM"
			set vm to make new virtual machine with properties {backend:qemu, configuration:{name:vmName, architecture:"aarch64", memory:(mem as integer), cpu cores:(cores as integer), hypervisor:true, uefi:true, drives:{{removable:true, interface:USB, source:(POSIX file winIso)}, {removable:true, interface:USB, source:(POSIX file unIso)}, {removable:true, interface:USB, source:(POSIX file vioIso)}, {interface:NVMe, guest size:(disk as integer)}}, network interfaces:{{mode:shared, hardware:"virtio-net-pci", address:mac}}, displays:{{hardware:"virtio-ramfb", dynamic resolution:true}}}}
			return id of vm
		end tell
	end run
	EOF
}

# The fallback: a complete ConfigurationVersion 4 bundle (the format UTM 4/5
# writes), registered by opening it. Removable drives need UTM's own
# bookmarks, so the ISOs become fixed, read-only CD images inside the bundle.
create_bundle() {
	local b="$NEO_WINVM_CACHE/$NEO_WINVM_NAME.utm" uuid disk
	[ ! -e "$b" ] || winvm_die "$b exists; remove it first"
	uuid="$(uuidgen)" disk="$(uuidgen).qcow2"
	mkdir -p "$b/Data"
	qemu-img create -q -f qcow2 "$b/Data/$disk" "${DISK_MB}M"
	cp -c "$win_iso" "$b/Data/win11-arm64.iso"
	cp -c "$unattend_iso" "$b/Data/neo-unattend.iso"
	cp -c "$virtio_iso" "$b/Data/virtio-win.iso"
	python3 -I - "$b/config.plist" "$uuid" "$NEO_WINVM_NAME" "$disk" "$NEO_WINVM_MAC" "$MEM_MB" "$CORES" <<-'EOF'
	import plistlib, sys, uuid as U
	out, vid, name, disk, mac, mem, cores = sys.argv[1:]
	cd = lambda img: {"Identifier": str(U.uuid4()).upper(), "ImageName": img, "ImageType": "CD",
	                  "Interface": "USB", "InterfaceVersion": 1, "ReadOnly": True}
	cfg = {
	  "ConfigurationVersion": 4, "Backend": "QEMU",
	  "Information": {"Name": name, "UUID": vid, "IconCustom": False, "Icon": "windows"},
	  "System": {"Architecture": "aarch64", "Target": "virt", "CPU": "default", "CPUCount": int(cores),
	             "MemorySize": int(mem), "ForceMulticore": False, "JITCacheSize": 0,
	             "CPUFlagsAdd": [], "CPUFlagsRemove": []},
	  "QEMU": {"UEFIBoot": True, "TPMDevice": True, "Hypervisor": True, "RTCLocalTime": False,
	           "RNGDevice": True, "BalloonDevice": False, "PS2Controller": False, "TSO": False,
	           "DebugLog": False, "AdditionalArguments": []},
	  "Drive": [cd("win11-arm64.iso"), cd("neo-unattend.iso"), cd("virtio-win.iso"),
	            {"Identifier": disk[:-6], "ImageName": disk, "ImageType": "Disk",
	             "Interface": "NVMe", "InterfaceVersion": 1, "ReadOnly": False}],
	  "Network": [{"Mode": "Shared", "Hardware": "virtio-net-pci", "MacAddress": mac,
	               "IsolateFromHost": False, "PortForward": []}],
	  "Display": [{"Hardware": "virtio-ramfb", "DynamicResolution": True, "NativeResolution": False,
	               "UpscalingFilter": "Linear", "DownscalingFilter": "Linear"}],
	  "Input": {"UsbBusSupport": "3.0", "UsbSharing": False, "MaximumUsbShare": 3},
	  "Sharing": {"DirectoryShareMode": "None", "DirectoryShareReadOnly": False, "ClipboardSharing": True},
	  "Serial": [], "Sound": [{"Hardware": "intel-hda"}],
	}
	plistlib.dump(cfg, open(out, "wb"))
	EOF
	open -a UTM "$b"
	for _ in $(seq 30); do
		winvm_utm "exists virtual machine \"$NEO_WINVM_NAME\"" | grep -q true && return 0
		sleep 1
	done
	winvm_die "UTM did not register $b"
}

if [ "$mode" = applescript ]; then
	if ! id="$(create_applescript)"; then
		echo "AppleScript creation failed; writing the bundle by hand"
		mode=bundle
	fi
fi
if [ "$mode" = bundle ]; then
	create_bundle
	id="$(winvm_utm "id of virtual machine \"$NEO_WINVM_NAME\"")"
else
	# What AppleScript cannot set: TPM 2.0 (Windows 11 wants it; LabConfig is
	# only the safety net). The RTC stays in UTC; firstlogon.ps1 tells Windows
	# so (RealTimeIsUniversal), and the guest's time zone is UTC too.
	plist="$UTM_DOCS/$NEO_WINVM_NAME.utm/config.plist"
	[ -f "$plist" ] || winvm_die "no $plist"
	plutil -replace QEMU.TPMDevice -bool YES "$plist"
	plutil -replace QEMU.RTCLocalTime -bool NO "$plist"
	plutil -replace Sharing.DirectoryShareMode -string None "$plist"
	plutil -replace Sound -json '[{"Hardware":"intel-hda"}]' "$plist"
	winvm_utm "reload configuration of virtual machine id \"$id\""
fi
echo "created $NEO_WINVM_NAME ($id)"

# Start, and get past "Press any key to boot from CD or DVD": the disk is
# blank, so the firmware boots the first CD, which waits a few seconds for a
# key and otherwise gives up and falls through to the UEFI shell. Enter is
# sent once a second for a minute (the prompt's time depends on the firmware's
# device scan). If the prompt was missed anyway, the shell is told to run the
# CD's boot loader, followed by more Enter. Setup, being unattended, shows no
# page these keys could act on.
winvm_utm "start virtual machine id \"$id\""
key() { osascript -e "tell application \"UTM\" to input keystroke virtual machine id \"$id\" text $1" >/dev/null 2>&1 || true; }
for _ in $(seq 60); do key return; sleep 1; done
key '"FS0:\\efi\\boot\\bootaa64.efi" & return'
for _ in $(seq 15); do sleep 1; key return; done
echo "booting the installer; waiting for SSH (20-40 minutes)"

"$NEO_WINVM_DIR/wait-ssh.sh" 5400

# The install media can go: the VM boots from its disk from now on.
echo "SSH is up at $(winvm_ip)"
if [ "$provision" = 1 ]; then
	"$NEO_WINVM_DIR/provision.sh"
fi
