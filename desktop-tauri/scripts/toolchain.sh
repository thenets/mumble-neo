#!/usr/bin/env bash
# Whether this host can build and run the Tauri desktop app (make desktop-tauri,
# desktop-tauri-test). Exit 0 when it can; otherwise print what is missing on one
# line and exit 1. scripts/gate.sh uses it to skip the suite with that line
# instead of failing on a host without the toolchain.
set -uo pipefail

PATH="$PATH:$HOME/.cargo/bin"
command -v "${CARGO:-cargo}" >/dev/null 2>&1 ||
	{ echo "no cargo on PATH or in ~/.cargo/bin (install Rust with rustup: https://rustup.rs)"; exit 1; }

case "$(uname -s)" in
	Darwin)
		# WKWebView ships with the OS. But the app raises macOS prompts (the login
		# keychain for WebKit's WebCrypto key, the microphone): on a Mac it runs only
		# where DESKTOP_TAURI_GATE=1 says prompts are fine (the test VM).
		[ "${DESKTOP_TAURI_GATE:-}" = 1 ] ||
			{ echo "macOS host: the app raises keychain and permission prompts, so it runs only with DESKTOP_TAURI_GATE=1 (set it in the test VM)"; exit 1; }
		;;
	Linux)
		pkg-config --exists webkit2gtk-4.1 libsoup-3.0 javascriptcoregtk-4.1 2>/dev/null ||
			{ echo "no WebKitGTK 4.1 dev packages (Debian/Ubuntu: apt-get install libwebkit2gtk-4.1-dev libsoup-3.0-dev librsvg2-dev pkg-config build-essential)"; exit 1; }
		[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || command -v xvfb-run >/dev/null ||
			{ echo "no display and no xvfb-run to make one"; exit 1; }
		;;
	*) echo "not set up for $(uname -s) yet (macOS first, then Linux)"; exit 1 ;;
esac
exit 0
