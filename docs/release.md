# Releasing the native apps on dist.thenets.org

`https://dist.thenets.org` is where the native apps are downloaded from, and
where their updaters will look. It is a static site, written by the
maintainer's `dist` tool (not public; publishing needs it and the site's
signing key, so only the maintainer releases). `dist.toml` at the root of this
repo tells it which files in `*/dist` are which platform and architecture.

This is separate from the container image (built from `main` and from release
tags after CI passes) and from the `v*` tag release workflow
(`android-release.yml` on GitHub, [ci.md](ci.md#releases-on-github): an APK
attached to the tag's GitHub release).

## A release

For the Rust production cutover, collect the evidence in the
[Rust release gate](rust-port/release-gate.md) before advancing the branch or
publishing. Use the candidate commit and version in every build and run record.

```sh
make release-build   RELEASE_VERSION=1.2.3
make release-publish RELEASE_VERSION=1.2.3 DIST_CHANNEL=beta DIST_STAGE_DIR=/path/to/site-mirror
```

- `release-build` runs `macos-dist`, `android-apk`, `windows-dist` and
  `linux-dist` one after the other, all with that version. The Windows and
  Linux ones build in their VMs. `RELEASE_TARGETS="macos-dist android-apk"`
  builds only some.
- `release-publish` adds the matching `*/dist` packages and generates channel
  metadata in a local mirror. It signs and verifies each generated Sparkle
  appcast before the mirror is ready to deploy. `DIST_FLAGS=--dry-run`
  previews the `dist` operation.
- Publishing the same version again adds the platforms built since; a file
  already published cannot change.
- `DIST_STAGE_DIR=/path/to/site-mirror macos/scripts/stage-release.sh promote --app-config dist.toml --version 1.2.3 --channel stable`
  copies the release to the stable channel's metadata and re-signs the appcasts.
- The text on <https://dist.thenets.org/mumble-neo/> above the downloads is
  [about.md](about.md) (`about` in `dist.toml`). Use
  `DIST_STAGE_DIR=/path/to/site-mirror macos/scripts/stage-release.sh regen --app-config dist.toml`
  to regenerate the staged pages and re-sign the appcasts.

`RELEASE_VERSION` defaults to the newest `v*` tag. The build number is the
commit count of `HEAD` (the macOS app's `CFBundleVersion`), and `HEAD` is
recorded as the release's commit (`RELEASE_COMMIT`; the manifest's `commit`,
linked next to the version on the download page), so publish from the
commit the packages were built from. A platform built later from another
commit is published in its own run, with `RELEASE_COMMIT` set to that
commit.

### Appcast signing and deployment

Seed `DIST_STAGE_DIR` with the current site tree so `dist` can preserve its
release history. Set `DIST_SIGNING_KEY` to the release key file if it is
stored outside `~/.config/dist/signing.key`. The staging command uses
Sparkle's `sign_update` from the macOS SwiftPM build and checks the resulting
signature with the public key in `macos/Resources/Info.plist`. Use inline
release notes (`DIST_FLAGS='--notes-file path/to/notes.md'`) for staged
appcasts. Sparkle also supports separately signed external release notes.
[Sparkle publishing documentation](https://sparkle-project.org/documentation/publishing/)

Before distributing the first build that requires signed feeds, sign and
deploy both published channel appcasts. Verify both appcasts in the staged
tree before deploying a release, promotion or regeneration:

```sh
macos/scripts/appcasts.swift "$DIST_STAGE_DIR"/mumble-neo/{stable,beta}/appcast.xml
```

For a channel that has yet to publish a macOS build, verify the appcast of
each published channel. Deploy the completed mirror using the site's release
process. Keep the signed appcast bytes unchanged in that process.

## The APK from the GitHub release

The APK is not uploaded to dist.thenets.org. `dist.toml`'s
`[github_release]` hosts the `android` files on the tag's GitHub release
(`android-release.yml` builds and signs it there). The Mac still publishes
it: `dist publish` signs the file and lists it in the manifest at its dist
URL (`/mumble-neo/releases/<version>/mumble-neo-<version>.apk`), after
checking the GitHub asset has the same bytes, and does not upload it. The
site answers that URL with a redirect to the asset, so the download link
and the updater's URL stay on dist, and the updater still checks the bytes
against the signed manifest. Every other platform is built and uploaded as
above.

For a release, download both names of the same 64-bit APK. The original
name targets arm64 in the manifest and the second targets x86_64.
The older updater must never see these as universal APKs.

```sh
git checkout v1.2.3
gh release download v1.2.3 -R thenets/mumble-neo -p 'mumble-neo-1.2.3.apk' -p 'mumble-neo-1.2.3-x86_64.apk' -D android/dist
make release-build   RELEASE_VERSION=1.2.3 RELEASE_TARGETS="macos-dist windows-dist linux-dist"
make release-publish RELEASE_VERSION=1.2.3 DIST_CHANNEL=beta DIST_STAGE_DIR=/path/to/site-mirror
```

- A missing or different asset stops `release-publish` before it uploads
  anything. `dist` checks the bytes, not the signer: check the APK was
  signed with the project's key (`apksigner verify --print-certs`).
  Tagged Android builds stop if the keystore is missing. Compare the
  signing certificate with the previous release before publishing.
- The release workflows never replace a published asset
  ([ci.md](ci.md#releases-on-github)), so the bytes dist signed stay the
  bytes GitHub serves.
- `native-release.yml` also attaches the macOS, Windows and Linux packages
  to the tag's release, with the names `dist.toml` expects
  ([ci.md](ci.md#native-releases-on-github)); `dist.toml` does not take them
  from there yet, so they are still built and uploaded as above. Taking
  them would mean adding their platforms to `[github_release]`, once a
  release has gone through the workflow.

## What is on the site

| Path | What |
|---|---|
| `/mumble-neo/` | The download page |
| `/mumble-neo/<channel>/manifest.json` (+ `.sig`) | The newest release of the channel, every platform; signed with the site's ed25519 key |
| `/mumble-neo/<channel>/appcast.xml` | Sparkle's signed appcast on macOS |
| `/mumble-neo/flatpak/repo/` | The signed Flatpak repository, one branch per channel |
| `/mumble-neo/<channel>/org.thenets.MumbleNeo.flatpakref` | What `flatpak install` takes to add that repository and install the channel's branch |
| `/mumble-neo/releases/<version>/` | The files; never rewritten. The APK's URL redirects to the tag's GitHub release asset |

Each client's updater documents how it reads and verifies the manifest
([macos.md](macos.md#updates), [windows.md](windows.md#updates),
[linux.md](linux.md#updates), [android.md](android.md#updates)).

## Signing, as it stands

- **macOS**: ad hoc unless `MACOS_SIGN_IDENTITY` names a certificate; not
  notarized. The embedded `Sparkle.framework` and its helpers are signed
  with the same identity, inside out, before the app. An ad hoc build adds
  `com.apple.security.cs.disable-library-validation` to the app (the
  hardened runtime refuses an ad hoc framework, which has no Team ID); a
  build with an identity keeps library validation ([macos.md](macos.md#embedding-and-signing)).
  Sparkle accepts an ad hoc update because the DMG's EdDSA signature is
  checked; but each ad hoc version is asked for the microphone and camera
  again. A Developer ID build keeps those permissions across versions;
  with `MACOS_NOTARY_PROFILE` set as well, `macos-dist` notarizes and staples
  the image ([macos.md](macos.md#developer-id-and-notarization)). Releases
  so far are ad hoc.
- **Android**: the debug key unless `ANDROID_KEYSTORE` (and its passwords) is
  set. An update only installs over a build signed with the same key. The
  maintainer keeps the release keystore and an env file with its variables
  outside the repo, backed up; CI gets the same values as Actions secrets
  ([ci.md](ci.md#releases-on-github)). On a Mac with Android Studio's SDK
  installed:

  ```sh
  set -a; . path/to/release.env; set +a
  ANDROID_HOME=~/Library/Android/sdk JAVA_HOME="$(/usr/libexec/java_home)" \
    make release-build RELEASE_VERSION=1.2.3 RELEASE_TARGETS=android-apk
  ```
- **Windows**: `windows/scripts/publish.ps1` supports optional Authenticode
  signing and verification before creating the zips. Supply the signing
  certificate's thumbprint via `WINDOWS_SIGN_THUMBPRINT` and install the
  Windows SDK's `signtool.exe` on the build host. `WINDOWS_SIGN_TOOL` can
  give its full path. The updater verifies the site's Ed25519 signatures
  over the manifest and each zip.
- **iPhone** ([ios.md](ios.md)): simulator builds are unsigned; a device
  build would sign with the team in `IOS_TEAM_ID`, and none has been made
  yet.

## Not there yet

- **macOS** checks the site with Sparkle 2 ([macos.md](macos.md#updates)):
  the channel's signed `appcast.xml`, chosen in Settings (Stable by default, or
  Beta), daily and from "Check for Updates…". It is off in debug builds and
  test mode. Version 0.1.0 was published before the updater existed, so its
  users update once by hand. Checked in the test VM: the app starts with
  the framework, the real beta feed offers 0.1.0 to an older build, and an
  ad hoc 0.0.1 updates itself to 0.0.2 from a local appcast
  ([macos.md](macos.md#testing-an-update-in-the-vm-only)).
- **Android** checks the channel's signed `manifest.json` itself
  ([android.md](android.md#updates)): Stable by default or Beta, daily
  while the app is open and from "Check now" (the picker's Updates button,
  or the gear in Android's App info), and installs through PackageInstaller
  after checking the signature, size and SHA-256; Android asks the user to
  confirm. It is off in debug builds. Version 0.1.0 was published before
  the updater existed, so its users update once by hand. An update installs
  only over an APK signed with the same key, so releases must keep using
  the release keystore. Checked on an emulator with debug builds and a
  throwaway key (0.1.0 → 0.2.0 → 0.3.0); not yet on a device or with the
  release key.
- **Windows** checks the site itself ([windows.md](windows.md#updates)):
  the channel's signed `manifest.json`, daily and from "Check for
  Updates…", then downloads, verifies and stages the zip beside the app and
  swaps the folder on restart, with a rollback. Off in debug builds and test
  mode. Releases must be cut with `RELEASE_BUILD` so the zip is stamped with
  its build; 0.1.0 (build 848) predates the updater, so its users update
  once by hand. Checked in the test VM against a local site on a throwaway
  key: 0.0.1 to a newer build, a tampered zip refused, a failed swap and a
  new build that does not start both rolled back, and an update held during
  a call until the user disconnects.
- **Linux** checks the site itself ([linux.md](linux.md#updates)), on the
  Windows app's shared core: the channel's signed `manifest.json`, daily
  and from "Check now" (Settings › Connection › Updates, or the tray menu).
  The **AppImage** downloads, verifies and stages the new AppImage beside
  itself and, on restart, a helper renames it over the old one (keeping a
  hard-linked backup until the new build is up, renaming it back if it does
  not start). The **Flatpak** cannot replace itself: it only says when a
  newer bundle is out, and points at the download page. Off in debug builds
  and test mode. `make linux-*` stamps the packages with `RELEASE_BUILD`;
  0.1.0 (build 848) predates the updater, so its users update once by hand.
  The AppImage embeds no update information for AppImageUpdate or Gear
  Lever: that path would be checked by nothing but TLS. A Flatpak installed
  from the site's signed repository (`/mumble-neo/flatpak/repo/`, added by
  the channel's `org.thenets.MumbleNeo.flatpakref`) is updated by
  `flatpak update`; `dist publish` and `dist promote` rebuild that
  repository, which needs a container engine and the repository's OpenPGP
  key where they run ([linux.md](linux.md#the-flatpak)). Checked in the Linux VM
  against a local site with a throwaway key (aarch64): an update applied
  after a held call, a tampered download refused, a new build that does
  not start rolled back; not yet against the real site or on x86_64.
- **iPhone**: not released ([ios.md](ios.md#not-there-yet)).
  `release-build` does not build it and `dist.toml` claims no file of it:
  an iPhone app cannot be sideloaded from a download page the way the APK
  is. It would reach users through TestFlight or the App Store (a paid
  Apple Developer Program membership, App Store Connect, review), which are
  not set up, and the store would then do the updates.
