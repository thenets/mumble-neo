#!/usr/bin/env bash
# smoke.sh [out-dir]: end-to-end check of the VM. Under lock.sh it syncs this
# worktree to ~/neo/vm-smoke, then
#   1. builds linux/vm/sample (NeoSmoke: libadwaita through Gir.Core) with
#      the VM's dotnet, shows it in neo's GNOME session (run-session.sh),
#      takes a screenshot (shot.sh): <out-dir>/smoke-adwaita.png;
#   2. builds the same app as a Flatpak with flatpak-builder against
#      org.gnome.Platform//48 and the dotnet9 SDK extension, installs it for
#      neo, runs it and takes a screenshot: <out-dir>/smoke-flatpak.png.
# Each step fails if the app is no longer running when the shot is taken.
# out-dir defaults to linux/vm/evidence/ (ignored by git).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

outdir="${1:-$NEO_LINUXVM_DIR/evidence}"
mkdir -p "$outdir"
outdir="$(cd "$outdir" && pwd -P)"
repo="$(git -C "$NEO_LINUXVM_DIR" rev-parse --show-toplevel)"

if [ "${NEO_LINUXVM_LOCKED:-}" != 1 ]; then
	NEO_LINUXVM_LOCKED=1 exec "$NEO_LINUXVM_DIR/lock.sh" -- "$0" "$outdir"
fi

vssh() { "$NEO_LINUXVM_DIR/ssh.sh" "$@"; }
home="/home/$NEO_LINUXVM_USER"
sample="$home/neo/vm-smoke/linux/vm/sample"

"$NEO_LINUXVM_DIR/wait-session.sh" 120
"$NEO_LINUXVM_DIR/sync.sh" "$repo" vm-smoke --dirty

# Shows the app for a few seconds, shoots, and checks it is still up.
show_and_shoot() {
	local unit="$1" png="$2"; shift 2
	"$NEO_LINUXVM_DIR/run-session.sh" --stop "$unit" >/dev/null
	"$NEO_LINUXVM_DIR/run-session.sh" -d -u "$unit" -- "$@" >/dev/null
	sleep 8
	"$NEO_LINUXVM_DIR/shot.sh" "$png"
	if ! vssh "systemctl --user is-active -q $unit"; then
		vssh "cat ~/neo/tmp/$unit.log" >&2 || true
		linuxvm_die "$unit is not running (crashed?)"
	fi
	vssh "cat ~/neo/tmp/$unit.log; systemctl --user stop $unit"
}

echo "== 1. NeoSmoke on the host GNOME"
vssh "cd $sample && dotnet build -c Release -nologo -v:minimal"
show_and_shoot neo-smoke "$outdir/smoke-adwaita.png" \
	"$sample/bin/Release/net9.0/NeoSmoke" --exit-after 120

echo "== 2. NeoSmoke as a Flatpak (org.gnome.Platform//48)"
vssh "set -o pipefail; cd $sample && flatpak-builder --user --install --force-clean \
	--state-dir=$home/neo/vm-smoke-flatpak/state $home/neo/vm-smoke-flatpak/build-dir org.thenets.NeoSmoke.yml 2>&1 | tail -25"
vssh "flatpak info --user org.thenets.NeoSmoke | sed -n '1,12p'"
show_and_shoot neo-smoke-flatpak "$outdir/smoke-flatpak.png" \
	flatpak run org.thenets.NeoSmoke --exit-after 120 --title "Mumble Neo Flatpak smoke"

echo "smoke: ok ($outdir/smoke-adwaita.png, $outdir/smoke-flatpak.png)"
