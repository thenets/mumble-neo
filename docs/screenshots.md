# Screenshots

The pictures on https://dist.thenets.org/mumble-neo/ (one tab per system,
`[platforms.<system>] screenshots` in `dist.toml`) are made by scripts in
`scripts/shots/` and use the demo scene or the Android debug app’s
built-in fake scenarios.

```sh
make server                       # the scene runs core/target/release/mumble-neo (NEO_SERVER_BIN overrides)
scripts/shots/run.sh docker       # writes docs/shots/docker/{call,chat,settings}.png
dist regen --app-config dist.toml --dry-run   # checks dist.toml and the images
```

## The scene

`node scripts/shots/scene.mjs [--port 18473] [--viewer Sam] [--data-dir DIR] [--no-auto-chat]`
(`SHOTS_PORT`, `SHOTS_VIEWER`, `SHOTS_DATA_DIR`).

- **Server:** the Rust server, core/target/release/mumble-neo (or
  `NEO_SERVER_BIN` / `--server-bin`), on `0.0.0.0:<port>`, TCP and UDP,
  named "Neo Demo", welcome text "Welcome to **Neo Demo**!", classic Mumble
  port off, data in a temporary directory removed on exit.
- **Channels:** Lobby, Game night, Music, Work › Standup, Work › Pairing,
  AFK.
- **Bots** (`server/test/shots`): one Go process (about 65 MB, a few % of
  one CPU) holding ten real clients: `internal/neoclient` with the E2EE
  state machine on, as the web client and libneo run it.
  - Game night: Ana (talking, all the time), Bruno, Carla (muted), Diego
    (muted and deafened).
  - Elsewhere: Elif in Music, Mika and Noor in Standup, Theo in Pairing,
    Lena in Lobby, Ravi in AFK (muted and deafened).
  - Ana, Bruno, Diego, Elif and Noor have generated gradient avatars; the
    others show initials.
  - Ana's voice is real Opus, a quiet synthetic vowel babble (about
    -30 dBFS) that never stops: the talking indicator is lit whenever a
    picture is taken. It is audible if a client plays it out loud: mute the
    output, or keep the volume down in a VM that forwards sound to the host.
- **Chat:** the server keeps no chat history, so the conversation (seven
  lines from Bruno, Ana, Carla and Diego; bold, italic, inline code, two
  emoji) is posted live in Game night:
  - automatically, 1.5 s after the viewer (a user named Sam) arrives in
    Game night;
  - on demand: `curl http://127.0.0.1:<port+1>/chat` (answers once all the
    lines are sent, about 2 s), `kill -USR1 <scene pid>`, or `chat` on the
    scene's stdin;
  - `curl http://127.0.0.1:<port+1>/auto-chat/off` (or `--no-auto-chat`)
    stops the automatic post, `/auto-chat/on` restores it. The call picture
    uses this: Game night before anyone wrote.
- **Ready:** one line, `SCENE READY {json}`, with `url`, `port`,
  `addresses` (this machine's IPv4 addresses), `control`, `chat`, `viewer`,
  `channel`, `serverName`, `adminToken`, `certSha256`, `dataDir`, `pid`.
  `GET http://127.0.0.1:<port+1>/info` returns the same JSON. The control
  port listens on loopback only.
- Ctrl-C (SIGINT/SIGTERM) stops the bots and the server and removes the
  temporary directory.

## The contract for a platform script

- Lives at `scripts/shots/<platform>.mjs` or `<platform>.sh`; `run.sh
  <platform>` finds it by name (docker is `web.mjs`). Arguments after `--`
  are passed to it.
- Writes `docs/shots/<platform>/call.png`, `chat.png`, `settings.png`:
  - **call**: the main window in Game night, Ana's talking indicator lit, no
    chat (switch the auto post off first);
  - **chat**: the same window after the conversation (`/chat`, then wait
    for the last line, "Ready when you are!");
  - **settings**: the settings window (the web one shows Voice with a live
    mic level).
- Live-scene captures join as **Sam** and enter **Game night**. Use a
  light theme and PNG, under 1 MiB if possible (5 MiB is dist’s limit,
  8 pictures per platform).
- For live-scene captures, starts its own scene or takes a running one through `--scene-url`
  (`web.mjs` accepts the control URL or the page URL), and leaves the auto
  post on when it is done.
- Nothing audible on the host, nothing real in a picture: no real names, no
  host names, no LAN addresses. Look at every picture before committing it.
- Add the files to `[platforms.<platform>] screenshots` in `dist.toml`.

## Notes for the native and Android captures

- **Address.** The server listens on every interface. A Tart VM reaches the
  host at its NAT gateway (192.168.64.1 here). Apps show the server address
  in places (the picker, the title,
  Settings), so either keep those out of the picture or give the guest a
  hosts-file name such as `demo.mumble-neo.test` and connect to that.
- **Certificates (TOFU).** The server's HTTPS certificate is self-signed
  and made on first start. Apps connecting to the scene ask once per `host:port`
  and pin it; a changed certificate on a pinned address is refused until the
  server is forgotten. So either:
  - accept it in test mode (macOS: `NEO_TEST_TOFU=accept`, which trusts a
    new certificate and never a changed one; see docs/macos.md for the
    other `NEO_TEST_*`, such as `NEO_TEST_JOIN=host:port/Game night` and
    `NEO_TEST_NAME=Sam`), or
  - run the scene with `--data-dir <dir>` so the certificate (and channels)
    survive between runs and the pin stays valid; `certSha256` in the ready
    line is the fingerprint the app shows.
  The QUIC certificate is never pinned; it is accepted through
  `/api/v1/info`.
- **Rate limit.** The server allows 2 connections per second per IP (burst
  10). The bots retry on 429; a capture that connects and reconnects quickly
  from the host may need to wait a moment too.
- **The trust prompt must not end up in a picture**: accept it, then take
  the pictures.
- **The bots buffer** everything they receive (neoclient is test tooling).
  That is a few MB an hour; restart the scene if it runs for a day.
- **Web specifics** (`web.mjs`): Playwright's Chromium from web/node_modules,
  1280x800 at device scale 2, `--mute-audio`, a silent WAV as Sam's
  microphone for call and chat (Chromium's default fake device beeps, which
  would light Sam's ring) and a voiced one for settings, CSP bypassed only
  to inject a style that hides toasts and the caret. pngquant and oxipng
  run if installed.
- **Windows specifics** (`windows.mjs`, `lib/windows-window.ps1`): holds
  `windows/vm/lock.sh` and builds the app in the VM in `C:\neo\shots`,
  skipping the build when nothing changed. It runs the app there in test
  mode (Sam, Game night, light theme) through the guest hosts-file name
  `demo.mumble-neo.test`, which points at the host. The pictures are taken
  inside the VM and cropped to the window's frame at 100% scale, with
  transparent rounded corners. Test mode uses a virtual audio device, so
  nothing is played. About 45 s with a current build, 1.5 min cold.
- **Linux specifics** (`linux.mjs`, `lib/linux-frame.py`): holds
  `linux/vm/lock.sh`, starts the Tart VM if it is stopped and stops it
  afterwards, builds Neo.Linux.App in `~/neo/shots`, and runs the app in
  test mode in the GNOME session, connected to `demo.mumble-neo.test`. The
  pictures are the app's own GTK render of its window (the test word
  `shot`), framed in the VM by `linux-frame.py`. The window is 1280x768 (the
  top bar takes 32 px of the screen), with mutter's auto-maximize off during
  the run. The VM has no audio device. About 70 s from a stopped VM.
- **Android specifics** (`android.mjs`). The debug APK uses the same named
  fake scenarios as the iPhone app. The standard run opens the channel
  roster, sample chat and Voice settings. Run
  `scripts/shots/run.sh android -- --keep` to reuse its headless Pixel 7
  emulator, or add `--no-build` to reuse an existing debug APK.
  `--serial emulator-N` selects an already-running emulator and leaves it
  running afterward. Use `--parity --out <dir>` to add the Join, reconnect, member, direct
  message, audio details, camera and dark-theme screens. The output
  records the revision to use when capturing the corresponding iPhone
  screens. The script takes each PNG with `adb screencap` in Android demo
  mode. It needs `ANDROID_HOME` with emulator, platform-tools,
  cmdline-tools and the Android 36 Google APIs arm64 image, and
  `JAVA_HOME`.
- **The README's iPhone animation** (`ios-hero.mjs`, `lib/phone-frame.py`):
  not a platform of `run.sh`, since the iPhone app is not on the download
  page. After `make server ios`, `node scripts/shots/ios-hero.mjs` records
  the app in the `mumble-neo-ios` simulator (dark, a synthetic microphone,
  silent output) and writes `docs/shots/ios/hero.webp` and `hero-still.png`,
  the picture for readers who prefer reduced motion. It needs ffmpeg and
  Python 3 with Pillow, and refuses to run while that simulator is booted.
  About a minute.
- **macOS specifics** (`macos.mjs`, `lib/mac-helper.swift`): the app runs
  in the Tart VM mumble-neo-mac, which the script starts and stops if it
  was stopped (it refuses while another VM runs), muting the guest first.
  The scene runs **in the guest**, on loopback: reaching the host needs
  macOS's Local Network permission, a prompt nothing may answer. So
  `--scene-url` is not supported there, and the chat is triggered on the
  scene's stdin. The guest's input volume is set to 0 for the run (its
  microphone hiss lit Sam's ring). The guest display is switched to
  1600x1000 points at 2x, and the pictures are `screencapture -l` of each
  window at 2x. About 90 s from a stopped VM.
- **Start the scene from the script.** Twice, a scene started by hand long
  before the capture lost its bots; a scene the script starts itself has
  not.
- **Refreshing the pictures on the site** is the `platform-screenshots`
  skill (`.claude/skills/platform-screenshots/SKILL.md`): one agent per
  platform, then commit, push and `dist regen`.
