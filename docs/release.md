# Releasing the native apps on dist.thenets.org

`https://dist.thenets.org` is where the native apps are downloaded from, and
where their updaters will look. It is a static site, written by the
maintainer's `dist` tool (not public; publishing needs it and the site's
signing key, so only the maintainer releases). `dist.toml` at the root of this
repo tells it which files in `*/dist` are which platform and architecture.

This is separate from the container image (built from `main` and from release
tags after CI passes) and from the `v*` tag release workflows
(`desktop-release.yml` and `android-release.yml` on GitHub,
[ci.md](ci.md#releases-on-github): the Electron installers and an APK
attached to the tag's GitHub release).

## A release

```sh
make release-build   RELEASE_VERSION=1.2.3
make release-publish RELEASE_VERSION=1.2.3 DIST_CHANNEL=beta
```

- `release-build` runs `macos-dist`, `android-apk`, `windows-dist` and
  `linux-dist` one after the other, all with that version. The Windows and
  Linux ones build in their VMs. `RELEASE_TARGETS="macos-dist android-apk"`
  builds only some.
- `release-publish` uploads every `*/dist` file of that version that
  `dist.toml` claims, then writes the signed manifest, the Sparkle appcast and
  the download pages. `DIST_FLAGS=--dry-run` shows what it would do.
- Publishing the same version again adds the platforms built since; a file
  already published cannot change.
- `dist promote --app-config dist.toml --version 1.2.3 --channel stable` moves
  a version that was on `beta` to `stable` without uploading it again.
- The text on <https://dist.thenets.org/mumble-neo/> above the downloads is
  [about.md](about.md) (`about` in `dist.toml`). After editing it, `dist
  regen --app-config dist.toml` puts it on the site without a release.

`RELEASE_VERSION` defaults to the newest `v*` tag. The build number is the
commit count of `HEAD` (the macOS app's `CFBundleVersion`), and `HEAD` is
recorded as the release's commit (`RELEASE_COMMIT`; the manifest's `commit`,
linked next to the version on the download page), so publish from the
commit the packages were built from. A platform built later from another
commit is published in its own run, with `RELEASE_COMMIT` set to that
commit.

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

So for a release, take the APK from the release instead of building it:

```sh
git checkout v1.2.3
gh release download v1.2.3 -R thenets/mumble-neo -p 'mumble-neo-1.2.3.apk' -D android/dist
make release-build   RELEASE_VERSION=1.2.3 RELEASE_TARGETS="macos-dist windows-dist linux-dist"
make release-publish RELEASE_VERSION=1.2.3 DIST_CHANNEL=beta
```

- A missing or different asset stops `release-publish` before it uploads
  anything. `dist` checks the bytes, not the signer: check the APK was
  signed with the project's key (`apksigner verify --print-certs`; a
  release run without the signing secrets signs with a debug key).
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
| `/mumble-neo/<channel>/appcast.xml` | The same for Sparkle on macOS |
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
- **Windows**: not signed; zips, no installer. The app's self-update trusts
  the site's ed25519 signature over the manifest and each zip, not
  Authenticode, so it works unsigned; SmartScreen still warns on the first
  launch of a downloaded zip.
- **iPhone** ([ios.md](ios.md)): simulator builds are unsigned; a device
  build would sign with the team in `IOS_TEAM_ID`, and none has been made
  yet.

## Not there yet

- **macOS** checks the site with Sparkle 2 ([macos.md](macos.md#updates)):
  the channel's `appcast.xml`, chosen in Settings (Stable by default, or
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
