# The desktop app

The desktop app (`desktop/`, Electron) runs mumble-neo as a program of its
own on Linux, macOS and Windows. It is a thin shell: it does not carry a copy
of the web client. It asks which server to use, then loads
`https://<server>/` in a locked-down window, so:

- the UI is the one that server serves, and it updates with the server
  exactly as in a browser ([deployment](deployment.md#updating));
- each server's identity key (the ECDSA key the web client signs the
  handshake with) lives in the app's own persistent storage, one per server,
  as it would in a browser profile;
- a server needs nothing extra for the app. Anything a browser can join, the
  app can.

What it adds to the web page:

- **Global push-to-talk**: the push-to-talk key works while another program
  has the focus. Hold to talk where the system allows it, toggle elsewhere
  ([below](#global-push-to-talk)).
- **A tray icon** showing the connection and whether you are muted or
  deafened, with a menu to mute, deafen, show the window, switch server and
  quit. Closing the window leaves the app in the tray.
- **An unread badge** on the dock or taskbar icon (and the tray) for chat
  messages that arrive while the window is not in front.
- **A screen-share picker**: sharing lists your screens and windows with
  thumbnails, where a browser would show its own dialog.
- **Switch server** in the app and tray menus, back to the server picker.

A second build of the same shell in Tauri, much smaller and macOS first, is in
progress in `desktop-tauri/` ([desktop-tauri.md](desktop-tauri.md)).

## Installing

CI's tag workflow attaches the installers to each `v*` release, with a
`SHA256SUMS.txt` beside them ([Releasing](#releasing)); no release has been
tagged yet, so for now build them from the tree. The Windows and Linux
installers are not signed (there is no Microsoft code-signing certificate
behind them), and the macOS ones are signed with a Developer ID and notarized
only when the project's Apple secrets are set in CI ([signing and notarizing
the macOS app](#signing-and-notarizing-the-macos-app)); otherwise they are
signed ad hoc. An unsigned or ad-hoc-signed app makes its system warn the
first time. That is expected; the steps below get past it.

| System | File | Notes |
|---|---|---|
| Linux x64 | `.AppImage` | one file, any distribution |
| Linux x64 | `.deb` | Debian, Ubuntu and derivatives; registers the `mumble-neo://` links |
| Windows x64 | `.exe` | the installer (per user, no administrator needed) |
| Windows x64 | `-win.zip` | the same app unpacked, nothing installed |
| macOS Intel | `.dmg`, `-mac.zip` with `x64` in the name | |
| macOS Apple silicon | `.dmg`, `-mac.zip` with `arm64` in the name | |

A release from the Forgejo workflow built without a macOS runner has the
macOS zips but no dmg ([releasing](#releasing)).

### Linux

The AppImage:

```sh
chmod +x mumble-neo-*.AppImage
./mumble-neo-*.AppImage
```

AppImages need FUSE 2. If it does not start with a `fuse` error, install it
(`sudo apt install libfuse2t64` on Ubuntu 24.04 and later, `libfuse2` before)
or run it with `--appimage-extract-and-run`. An AppImage registers no menu
entry or `mumble-neo://` handler by itself; AppImageLauncher or Gear Lever do
that, or use the deb.

The deb:

```sh
sudo apt install ./mumble-neo_*_amd64.deb
```

### Windows

Run the installer. SmartScreen stops an unsigned program with "Windows
protected your PC": choose **More info**, then **Run anyway**. The app
installs for your user only, adds a Start menu entry, registers
`mumble-neo://` links, and is removed from **Settings → Apps**.

The zip needs no installation: extract it and run the `.exe` inside. It
registers no links, and SmartScreen asks the same question.

### macOS

Open the dmg and drag the app to **Applications**. A notarized build opens
like any other downloaded app, after macOS asks once whether to open it.
Gatekeeper refuses an ad-hoc-signed one the first time ("cannot be opened because Apple cannot check it
for malicious software", or "the developer cannot be verified"):

- macOS 14 and earlier: in Finder, **right-click the app → Open**, then
  **Open** in the dialog. It asks once.
- macOS 15 and later: try to open it once, then **System Settings →
  Privacy & Security**, scroll to "mumble-neo was blocked", **Open Anyway**,
  and confirm with your password.
- Or, from a terminal, drop the quarantine flag the download put on it:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/mumble-neo.app"
  ```

If it says the app "is damaged and can't be opened" (seen with a zip built
off macOS on Apple silicon, where every binary must carry at least an ad-hoc
signature), sign it ad hoc on your Mac after the `xattr` command:

```sh
codesign --force --deep --sign - "/Applications/mumble-neo.app"
```

From the zip: double-click it to extract, move the app to Applications, and
do the same.

## First run: the server picker

The app opens on the server picker:

- Type the server as `host:port`, for example `voice.example.com:8443` or
  `192.168.1.10:8443`: the same address you would open in a browser,
  without `https://`.
- Servers you have used are listed, most recent first; pick one to connect,
  or remove it from the list.
- Next time, the app opens the last server straight away. **Switch server**
  (app menu, tray menu) goes back to the picker.

Once the page loads it is the usual web client: the join screen, then the
server. Joining again by itself works as in a browser (the last server, when
it took no password or the password is remembered).

`mumble-neo://host:port` links open the app on that server, starting it if
needed: put them in a chat, a wiki or an invitation. The app only ever loads
`https://` from them.

Your identity is per server and per app. The app does not share keys with
your browser, so on a server where you registered from a browser you are a
new identity until you add this one to your account: create a link code in
the browser and enter it on the app's join screen ("Admin token or account
link code"), as for any other device.

## Certificates

A server whose certificate your system trusts (a public CA, Let's Encrypt
through `-acme-domains`) loads with no question, as in a browser.

A server with a self-signed certificate (the development default, `make dev`)
gets **trust on first use**:

1. The first connection shows the certificate's SHA-256 fingerprint and asks
   whether to trust it. Compare it with the server's own, when you can:

   ```sh
   openssl x509 -in <data-dir>/tls/cert.pem -noout -fingerprint -sha256
   ```

   or, from any machine:

   ```sh
   openssl s_client -connect host:8443 </dev/null 2>/dev/null \
     | openssl x509 -noout -fingerprint -sha256
   ```

2. Trusting it pins that fingerprint to that `host:port`. From then on the
   app connects without asking as long as the server presents the same
   certificate.
3. If the certificate ever changes, the app **refuses to connect** and shows
   the old and new fingerprints. That is what an attacker in the middle looks
   like, and also what a server whose data directory was reset (a new
   `<data-dir>/tls`) or that moved to a new certificate looks like.

The QUIC listener's short-lived certificate is not part of this: the page
trusts it through the hashes in `/api/v1/info`, as in a browser, and only the
HTTPS certificate is pinned.

### Resetting a pin

When you know why the certificate changed: in the server picker, remove the
server from the list, which forgets its pin, then connect again and trust the
new fingerprint. Forgetting the pin does not touch the server's identity key:
you come back as the same user.

To forget every pin and every remembered server, quit the app and delete the
settings file in its data directory ([below](#where-data-lives)); the
identity keys stay.

## Global push-to-talk

Set push-to-talk and its key in **Settings** as usual. In the app the key
also works while another program has the focus.

| System | Hold to talk | Notes |
|---|---|---|
| Windows | yes | no permission needed |
| macOS | yes, after granting permission | Accessibility and Input Monitoring, below |
| Linux, X11 session | yes | |
| Linux, Wayland session | toggle only | press once to start talking, again to stop |

Holding needs to see the key go down and come back up anywhere on the
system. The app does that with a system-wide keyboard hook (uiohook), which
Windows, macOS (with permission) and X11 allow. Wayland does not let a
program see keys typed into other programs, so there the app registers the
key as a global shortcut instead, which only reports presses: the key
toggles talking, and the tray icon shows when you are on air. Inside the
app's own window holding works everywhere, as on the web page. An X11
session (often "GNOME on Xorg" or "Plasma (X11)" at the login screen) gives
you hold-to-talk on Linux.

### macOS: Accessibility and Input Monitoring

The first time global push-to-talk is turned on, macOS asks for permission:

1. **System Settings → Privacy & Security → Accessibility**: turn on
   mumble-neo.
2. **System Settings → Privacy & Security → Input Monitoring**: turn on
   mumble-neo.
3. Quit and reopen the app: macOS applies both only at start.

Until then the key works only while the app's window is in front. An app
replaced by a new version, or one signed ad hoc again, can look like a new
program to macOS: if push-to-talk stops working after an update, remove the
entry from both lists with **−**, then add it back.

## Screen sharing

Sharing opens the app's picker: choose a screen or a window.

- **macOS**: the first share asks for **Screen & System Audio Recording**
  (**Screen Recording** before macOS 15) in **System Settings → Privacy &
  Security**. Turn on mumble-neo and reopen the app; until then the picker's
  thumbnails show only the desktop background and your own windows.
- **Linux, Wayland**: the system's own dialog (xdg-desktop-portal and
  PipeWire) chooses what to share; the app's picker is skipped.
- **Windows**, Linux on X11: no permission is needed.

## Microphone and camera

The app itself never asks: it grants the microphone and the camera to the
server you chose, and to nothing else (not the picker, not any other
origin). What asks is the operating system, once for the whole app:

| System | Microphone | Camera (the voice bar's **Camera** button) |
|---|---|---|
| macOS | a prompt the first time you join: "mumble-neo would like to access the microphone", then **System Settings → Privacy & Security → Microphone** | a prompt the first time you turn the camera on: "mumble-neo would like to access the camera", then **Privacy & Security → Camera** |
| Windows | no prompt; **Settings → Privacy & security → Microphone**, "Let desktop apps access your microphone" must be on | no prompt; **Settings → Privacy & security → Camera**, "Let desktop apps access your camera" must be on |
| Linux | no prompt (PulseAudio / PipeWire) | no prompt; the camera is opened directly (`/dev/video*`), which a desktop session normally allows its user |

When the system says no, the web client reports it as a refused
permission ("Camera access was denied…"): in the app the setting to change
is the system's one above, not a browser site setting. On macOS, an app
replaced by a new version or signed ad hoc again can look like a new
program, as with push-to-talk: if the camera or microphone stops working
after an update, turn mumble-neo off and on again in that list (or remove
it with **−** and let it ask again).

The camera list in **Settings → Video** shows the cameras by name, as in a
browser once the page may use the camera.
Turning the camera off releases the device (the camera light goes out).

## Where data lives

Everything the app keeps is in one directory:

| System | Directory |
|---|---|
| Linux | `~/.config/mumble-neo` (or `$XDG_CONFIG_HOME/mumble-neo`) |
| macOS | `~/Library/Application Support/mumble-neo` |
| Windows | `%APPDATA%\mumble-neo` |

In it: the app's settings (remembered servers, the last one, the pinned
certificate fingerprints) and the window's web storage (IndexedDB and local
storage, which hold each server's identity key and the web client's own
settings), plus caches.

Deleting the directory resets the app completely, **identity keys
included**: on a server where you registered, the account then belongs to a
key nobody has. Link another device first (a link code from it), or keep a
copy of the directory. Uninstalling (the deb, the Windows installer) leaves
the directory in place.

## Building from source

Requirements: Node 24 (npm) and `make`; building the deb also needs the
usual packaging tools electron-builder fetches for itself. The app does not
need the Go toolchain; its smoke test does, for the server it connects to.

```sh
make desktop                                # npm ci + compile desktop/
make desktop-run DESKTOP_SERVER=host:port   # start it from the tree, on that server
make desktop-dist                           # installers for this machine's system, in desktop/dist/
make desktop-dist DESKTOP_TARGETS="--linux --win"   # other targets (electron-builder's flags)
make desktop-test                           # Playwright smoke test against a real server (make server first)
```

`desktop-run` opens a window, so run it on a machine with a display (or
forward one); `desktop-test` runs under xvfb on a headless machine. On a
macOS host the gate skips it unless `DESKTOP_GATE=1` (set it in the test VM):
the app raises keychain and permission prompts there.

From Linux, `--win` needs wine (or the `electronuserland/builder:wine`
image, which the Forgejo workflow uses; GitHub's builds on Windows), and `--mac` builds only the zip: a dmg needs macOS.

## Releasing

Pushing a `v*` tag releases the app alongside the image
([CI](ci.md#releases-on-github)):

```sh
git tag v1.2.3
git push origin v1.2.3
```

`.github/workflows/desktop-release.yml` builds the installers with the
tag's version (`1.2.3`) and attaches them, with `SHA256SUMS.txt`, to the
`v1.2.3` GitHub release, creating it if it does not exist: AppImage and deb
(x64), the NSIS installer and a zip (x64, built on a GitHub-hosted Windows runner), and dmgs and
zips (x64, arm64) built on a GitHub-hosted Mac, signed with the project's
Developer ID and notarized when the secrets below are set, signed ad hoc
otherwise (with a warning on the run). A tag with
a `-` in it (`v1.3.0-rc.1`) makes a pre-release. Running the workflow by hand
with a tag builds that tag again and replaces the assets of the same name.

`.forgejo/workflows/desktop-release.yaml`, which does the same for the
Forgejo release (macOS dmgs only with a macOS runner there, otherwise
Linux-built zips), stays until a tagged release has gone through the GitHub
one ([CI](ci.md#releases-on-github)).

### Signing and notarizing the macOS app

`desktop-release.yml` signs the macOS app with a **Developer ID
Application** certificate, and has Apple notarize it, when these repository
secrets are set (**Settings → Secrets and variables → Actions**). All are
optional; only the `macos` job's steps read them, and the workflow never runs
on pull requests.

| Secret | What |
|---|---|
| `MACOS_CERTIFICATE_P12` | the Developer ID Application certificate with its private key, exported as a `.p12` file, base64-encoded |
| `MACOS_CERTIFICATE_PASSWORD` | the password the `.p12` was exported with |
| `APPLE_ID` | notarization with an Apple ID: the account's email address |
| `APPLE_APP_SPECIFIC_PASSWORD` | an app-specific password for that Apple ID ([account.apple.com](https://account.apple.com) → Sign-In and Security → App-Specific Passwords) |
| `APPLE_TEAM_ID` | the ten-character Team ID ([developer.apple.com](https://developer.apple.com/account) → Membership details) |
| `APPLE_API_KEY_P8` | or notarization with an App Store Connect API key: the text of the `AuthKey_XXXXXXXXXX.p8` file |
| `APPLE_API_KEY_ID` | that key's Key ID |
| `APPLE_API_ISSUER` | the Issuer ID shown above the keys list |

Set the three Apple ID secrets *or* the three API key secrets; a partial set
fails the job rather than releasing an app that silently skipped
notarization. If both sets are complete, the Apple ID is used.

What the job does with them:

- **No certificate**: the app is signed ad hoc, as `electron-builder.yml`
  asks (`mac.identity "-"`, no hardened runtime), and the run carries a
  warning. Notarization secrets are ignored.
- **Certificate, no notarization secrets**: signed with the Developer ID
  under the hardened runtime, with a warning that it is not notarized
  (Gatekeeper still warns on a downloaded copy).
- **Certificate and notarization secrets**: signed, then notarized and
  stapled by electron-builder before the dmg and zip are made.

The certificate is imported into a temporary keychain, and the API key
written to a file, under `$RUNNER_TEMP`; a step that runs whatever happened
deletes both. A Developer ID build runs under the hardened runtime with the
entitlements in `desktop/build/entitlements.developer-id.plist` (Electron's
JIT, native modules, microphone and camera); without the device entitlements
macOS would deny the app the microphone and camera.

**Exporting the `.p12`.** The certificate is made by the Apple Developer
account holder: on [developer.apple.com](https://developer.apple.com/account/resources/certificates)
→ Certificates → **+** → **Developer ID Application**, with a certificate
signing request from Keychain Access (**Keychain Access → Certificate
Assistant → Request a Certificate From a Certificate Authority**, saved to
disk). Download the certificate and double-click it, so that it lands in the
login keychain next to the private key the request created. Then:

1. In Keychain Access, **login** keychain, **My Certificates**: expand
   "Developer ID Application: *Your Name* (*TEAMID*)" and check that a
   private key is under it (without one, the export cannot sign anything).
2. Right-click the certificate → **Export "Developer ID Application: …"**,
   format **Personal Information Exchange (.p12)**, and set a strong
   password: that is `MACOS_CERTIFICATE_PASSWORD`.
3. Store it, base64-encoded, as the secrets, and delete the file:

   ```sh
   base64 -i DeveloperID.p12 | gh secret set MACOS_CERTIFICATE_P12
   gh secret set MACOS_CERTIFICATE_PASSWORD     # prompts for the password
   rm DeveloperID.p12
   ```

   (Without `gh`: `base64 -i DeveloperID.p12 | pbcopy` and paste it in the
   secret's form.)

For an API key instead of an Apple ID: [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api)
→ Users and Access → Integrations → App Store Connect API → Team Keys →
**+**, with the Developer role. The `.p8` downloads only once:

```sh
gh secret set APPLE_API_KEY_P8 < AuthKey_XXXXXXXXXX.p8
gh secret set APPLE_API_KEY_ID      # the Key ID column
gh secret set APPLE_API_ISSUER      # the Issuer ID above the list
```

A run's "Check the signature" step shows which certificate signed the app
and whether a notarization ticket is stapled to it. On a Mac,
`spctl -a -vv /Applications/mumble-neo.app` should answer `source=Notarized
Developer ID`.
