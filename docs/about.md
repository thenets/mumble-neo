## Voice chat for small groups

Mumble Neo is low-latency group voice in a tree of channels: join a room and
talk, with push-to-talk or voice activity. It keeps the feature set and the
permission model of Mumble, on a new protocol, with one small server you run
yourself. It is an independent project, not affiliated with Mumble
([below](#not-mumble)).

There are no accounts to create. Each device has its own key; pick a name
and join. Voice between people is end-to-end encrypted.

## What you can do

- **Talk** in channels and subchannels, with per-person volume, local mute,
  whisper to one person and shout to several channels.
- **Chat** in text with a channel or one person.
- **Turn on your camera**; the people in your channel show in a grid.
- **Share your screen**, with its sound, from the web client.
- **Run the room**: mute, kick and ban, registered names, and per-channel
  permissions and groups, as in Mumble.

## The apps

Every app talks to the same servers, and to people who joined from a
browser.

| Platform | App | Needs |
|---|---|---|
| macOS | native, Intel and Apple silicon | macOS 15 or later |
| Windows | native, x64 and ARM64 | Windows 11 |
| Linux | AppImage or Flatpak, x86_64 and aarch64 | a current desktop |
| Android | Native APK on Beta | Android 10 or later, arm64 or x86-64 |

The native desktop apps cover joining, channels, chat, voice and camera
video. Screen sharing, attachments and the administration screens are in the
web client for now: open the server's address in a browser.

## Installing

Follow the steps for your device.

- **macOS** — Open the `.dmg` and drag the app to Applications.
- **Windows:** unpack the `.zip` into a folder of your own (not Program
  Files) and start `MumbleNeo.exe`. On the SmartScreen notice, choose More
  info › Run anyway.
- **Linux:** make the AppImage executable and run it, or install the
  `.flatpak` file.
- **Android** — Open the signed `.apk` and allow your browser to install
  apps. To try the native app, choose Beta. **Keep the old app installed
  and update it in place.** Uninstalling or clearing data erases your
  identity keys. For each registered account, enter the original server
  address, choose **Recover previous account**, check the name and tap
  **Link account**. Enter passwords and tokens again.

After that the apps keep themselves up to date from this site. They never
restart in the middle of a call. The Flatpak only tells you about a new
version.

## You need a server

Mumble Neo connects to a server that you or a friend run. It is one program,
or one container:

```
docker run -p 8443:8443/tcp -p 8443:8443/udp -v mumble-neo:/data \
  dist.thenets.org/mumble-neo:latest
```

Then open `https://<the server>:8443` in a browser, or type the address in
one of the apps.

## Not Mumble

Mumble Neo is an independent project, not affiliated with or endorsed by the
Mumble project or its developers. It has its own protocol: its apps cannot
connect to a Mumble server. A Mumble Neo server does let stock Mumble
clients (1.3 to 1.5) join, through a gateway on port 64738 (publish it, TCP
and UDP, to use it), with a few features missing and without end-to-end
encryption for their audio.
