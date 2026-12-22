# Features

- Channels in a tree; permanent and temporary channels; channel links;
  descriptions; user limits; drag-and-drop moves.
- Voice: voice activity or push-to-talk, per-user volume and local mute,
  priority speaker, whisper to users, shout to channels (with links and
  subchannels), listening to other channels, loopback test, positional audio
  (through the page's JavaScript API).
- Text chat to a channel, a channel tree or a person, with a Markdown subset
  and attachments.
- Video: screen sharing (with its audio) and camera video, both at once if
  you like, VP9 in WebCodecs over the same QUIC connection. Each sender
  adapts its bitrate, frame rate and size to its uplink and sends two layers;
  the server picks a layer and frame rate per viewer. Cameras of your channel
  show in a grid above the chat, each received at the size its tile needs;
  a quality preset caps what you send and what you receive
  ([protocol](protocol.md#12-camera-video)).
- Mute, deafen and suppress (self and by an admin); kick and ban (by
  identity or address, with expiry); registration, registered-only servers,
  server password.
- Mumble's ACL model: per-channel ACLs and groups with inheritance, the same
  permission bits, `#token` and `$fingerprint` groups.
- Comments and avatars, user statistics, plugin data between clients.
- Automatic reconnection with state re-applied; a clear message instead of a
  join screen in browsers that cannot run it.
- Opening the page again joins the last server by itself when it took no
  password or the password is remembered (not after Disconnect, until the
  next join by hand).
- The web client updates itself: a page left open across a server upgrade
  reloads into the new build and joins the same channel again
  ([deployment](deployment.md#updating)).
- A Tauri desktop shell in progress (macOS first) with global push-to-talk,
  a tray icon with connection and mute status and an unread badge
  ([desktop-tauri.md](desktop-tauri.md)).
- An Android app that keeps voice going with the screen off, with a native
  channel tree, chat, cameras and certificate pinning ([android.md](android.md)).
- Native apps for macOS, Windows and Linux ([macos.md](macos.md),
  [windows.md](windows.md), [linux.md](linux.md)),
  and a native iPhone app on the Mac app's code, in progress and not yet
  distributed ([ios.md](ios.md)).
- Stock Mumble clients can join through the built-in gateway
  ([docs/mumble-classic.md](mumble-classic.md)).
