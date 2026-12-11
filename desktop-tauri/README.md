# mumble-neo desktop (Tauri)

The desktop app in [Tauri 2](https://tauri.app): a thin shell around a
server's own web client, on the system web view (WKWebView on macOS), so the
`.app` is about 4 MB. macOS first; Linux and Windows later. It bundles no web client: it asks
for a server, then loads `https://<host:port>/`.

```sh
make desktop-tauri                                # the picker page (into out/), then a debug build
make desktop-tauri-run DESKTOP_SERVER=host:port   # run it on that server
make desktop-tauri-dist                           # Mumble Neo.app + .dmg in target/release/bundle/
make desktop-tauri-test                           # cargo test + the smoke suite (make server first)
```

- `src/main.rs`: the window, the server picker, opening a server
- `src/launch.rs`: which server opens at launch (a link before the last one)
- `src/address.rs`, `src/store.rs`: addresses and the settings file
  (`cargo test`)
- `src/bridge.rs`: `window.neoDesktop`, the menu and tray
- `src/walls.rs`: trust on first use, navigation and permissions
- `src/testmode.rs`: the record the smoke suite reads (`test/smoke.mjs`)
- `scripts/toolchain.sh`: whether this host can build it (the gate skips without)
- `picker/`: the server picker page, plain HTML, CSS and JavaScript (no
  build step); `make desktop-tauri-assets` copies it, with its logo from
  `design/icons`, into `out/`, the `frontendDist`

[docs/desktop-tauri.md](../docs/desktop-tauri.md) has the status, where data
lives, test mode and CI.
