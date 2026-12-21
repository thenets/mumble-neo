# Configuration reference

Every setting is a command-line flag of `mumble-neo`, and every flag except
`-version` and `-healthcheck` can also be set from the environment as
`MUMBLE_NEO_<NAME>`: upper case, dashes as underscores (`-allow-any-origin`
is `MUMBLE_NEO_ALLOW_ANY_ORIGIN`). A flag given on the command line wins over
the environment. An unknown `MUMBLE_NEO_*` variable is reported as a warning
at start, so a typo does not go unnoticed.

This page is generated from the code (`server/internal/config/config.go`,
plus `-acme-http-listen`, `-version` and `-healthcheck` in
`server/cmd/mumble-neo`); `mumble-neo -h` prints the same list. The container
image sets `MUMBLE_NEO_LISTEN=0.0.0.0:8443` and `MUMBLE_NEO_DATA_DIR=/data`.

List values (`-allowed-origins`, `-trusted-proxies`, `-acme-domains`,
`-admin-fingerprints`) are comma separated. Sizes are bytes.

Settings marked **runtime** can also be changed by an admin from the web
client while the server runs; a value an admin set wins over the flag (see
[Runtime settings](#runtime-settings)).

## Network

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-listen` | `MUMBLE_NEO_LISTEN` | `:8443` | host:port for HTTPS (TCP) **and** HTTP/3 + WebTransport (UDP). Both protocols use the same number. |
| `-http-listen` | `MUMBLE_NEO_HTTP_LISTEN` | off | Also serve the site, `/api/v1/info` and the WebSocket relay in **plain HTTP** on this **loopback** host:port, for a reverse proxy on the same machine that terminates TLS and can only speak plain HTTP upstream (a DedNets http export). Set `-trusted-proxies 127.0.0.1` with it. |
| `-public-url` | `MUMBLE_NEO_PUBLIC_URL` | derived from the request `Host` | Base URL advertised in `/api/v1/info` (the WebTransport URL is this + `/neo/v1`). Must be `https://`. Set it when clients reach the server under a name or port the request does not show. |
| `-allowed-origins` | `MUMBLE_NEO_ALLOWED_ORIGINS` | same host only | Extra page Origins (`scheme://host[:port]`) allowed to open a WebTransport session or relay WebSocket, for a web client hosted elsewhere. |
| `-allow-any-origin` | `MUMBLE_NEO_ALLOW_ANY_ORIGIN` | `false` | Skip the Origin check. Development only: any web page could then connect on a visitor's behalf. |
| `-trusted-proxies` | `MUMBLE_NEO_TRUSTED_PROXIES` | none | Reverse proxies (IP addresses or CIDRs, e.g. `192.168.1.20,10.0.0.0/8`) in front of the HTTPS port. For a WebSocket relay connection from one of them, the client address (bans, rate limits) is the right-most `X-Forwarded-For` entry that is not a trusted proxy, and its `X-Forwarded-Host` stands in for `Host` (Origin check, handshake authority). Without it both headers are ignored. See [deployment.md](deployment.md#behind-a-reverse-proxy). |

## Storage

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-data-dir` | `MUMBLE_NEO_DATA_DIR` | `data` | Holds `neo.db` (SQLite: channels, ACLs, groups, registrations, keys, bans, blobs), `tls/` (the development HTTPS certificate) and `acme/` (the ACME cache). Created if missing. Back it up. |

## TLS

With none of these set the server runs in **development mode**: a
self-signed HTTPS certificate in `<data-dir>/tls/dev-cert.pem` (valid one
year; the browser shows one warning, accept it once) and a rotating QUIC
certificate kept in memory (ECDSA P-256, valid 13 days, rotated daily), whose
current and next SHA-256 hashes `/api/v1/info` publishes so the browser
trusts it through `serverCertificateHashes`. See
[deployment.md](deployment.md#certificates).

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-tls-cert` | `MUMBLE_NEO_TLS_CERT` | | PEM certificate chain for both listeners. Reloaded on `SIGHUP` and when the file changes (checked every 10 s). |
| `-tls-key` | `MUMBLE_NEO_TLS_KEY` | | PEM private key for `-tls-cert`. The two go together. |
| `-acme-domains` | `MUMBLE_NEO_ACME_DOMAINS` | | Get certificates from an ACME CA (Let's Encrypt) for these names, via TLS-ALPN-01 on the HTTPS port. Exclusive with `-tls-cert`. |
| `-acme-email` | `MUMBLE_NEO_ACME_EMAIL` | | ACME account contact. |
| `-acme-directory` | `MUMBLE_NEO_ACME_DIRECTORY` | Let's Encrypt production | ACME directory URL (use the staging URL while testing). |
| `-acme-http-listen` | `MUMBLE_NEO_ACME_HTTP_LISTEN` | | With `-acme-domains`, also answer HTTP-01 challenges (and redirect to HTTPS) on this address, e.g. `:80`. |

## Server identity and admission

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-server-name` | `MUMBLE_NEO_SERVER_NAME` | `mumble-neo` | **Runtime.** Display name (join screen, `/api/v1/info`), at most 128 bytes. |
| `-welcome-text` | `MUMBLE_NEO_WELCOME_TEXT` | | **Runtime.** Shown after joining (Markdown subset). |
| `-welcome-text-file` | `MUMBLE_NEO_WELCOME_TEXT_FILE` | | Read the welcome text from this file; wins over `-welcome-text`. A welcome text an admin set wins over both. |
| `-server-password` | `MUMBLE_NEO_SERVER_PASSWORD` | | Password required from unregistered users. Registered identities skip it. |
| `-registered-only` | `MUMBLE_NEO_REGISTERED_ONLY` | `false` | **Runtime.** Refuse unregistered identities. |
| `-admin-token` | `MUMBLE_NEO_ADMIN_TOKEN` | generated | The admin bootstrap token. On the first start with an empty database the server generates one and logs it once (`admin_bootstrap_token=…`, level warn); the first identity to present it from the join screen is registered into the root `admin` group, and the token is spent. Setting this flag arms the given token instead (logged only as "armed"), on any start while no user is registered yet or a token is still pending. A pending generated token is not logged again on later starts. |
| `-admin-fingerprints` | `MUMBLE_NEO_ADMIN_FINGERPRINTS` | | Identity fingerprints (64 lowercase hex characters, shown on the join screen) with immutable superuser rights: every permission, cannot be kicked, banned or edited. |
| `-max-users` | `MUMBLE_NEO_MAX_USERS` | `100` | **Runtime.** Concurrent users (1–100000). |
| `-max-registered-users` | `MUMBLE_NEO_MAX_REGISTERED_USERS` | `1000` | **Runtime.** Most registered accounts (0–1000000, `0` = no limit). Once that many exist, `RegisterUser` fails with `CODE_REGISTRATION_LIMIT`, for self-registration and for an admin registering someone else alike; the web client says the server has reached its limit. Lowering it deletes nobody. Redeeming the admin bootstrap token, `mumble-neo admin grant` and linking another key to an existing account are not limited. |
| `-account-retention` | `MUMBLE_NEO_ACCOUNT_RETENTION` | `8760h` (365 days) | A registered account that has not connected for this long is deleted, like an admin removing it: its keys, group memberships and user ACL entries go, and its avatar and comment blobs follow after `-blob-gc-age`. Never deleted, whatever their age: accounts online now, accounts named anywhere in an ACL (a member of any channel group, such as the root `admin` group, or the subject of a user entry), and accounts holding an `-admin-fingerprints` key. Connecting and leaving both count as use. Accounts that existed before the upgrade that added this count as used at the upgrade. Go duration, `0` = never, otherwise at least `1h`. Checked hourly. |

## Limits

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-max-bandwidth` | `MUMBLE_NEO_MAX_BANDWIDTH` | `82000` | **Runtime.** Voice bandwidth per user, bits/s (8000–1000000); the default fits 40 kbit/s Opus with its packet and encryption overhead. Clients pick their bitrate under it; excess frames are dropped. |
| `-text-message-length` | `MUMBLE_NEO_TEXT_MESSAGE_LENGTH` | `5000` | **Runtime.** Text message length (1–200000). |
| `-max-avatar-bytes` | `MUMBLE_NEO_MAX_AVATAR_BYTES` | `131072` (128 KiB) | **Runtime.** Avatar size (≤ 16 MiB). |
| `-max-attachment-bytes` | `MUMBLE_NEO_MAX_ATTACHMENT_BYTES` | `4194304` (4 MiB) | **Runtime.** Text-message attachment size (≤ 256 MiB, and not above `-blob-uploads-in-flight-bytes` unless that is 0). |
| `-uplink-bandwidth` | `MUMBLE_NEO_UPLINK_BANDWIDTH` | `0` | The server's outgoing link capacity, bits/s (e.g. `100000000` for 100 Mbit/s). Nothing is limited by it: the admin **Server status** window shows outgoing traffic against it and warns from 80% (error from 95%). `0` = unknown, no warning. |
| `-blob-upload-bytes-per-minute` | `MUMBLE_NEO_BLOB_UPLOAD_BYTES_PER_MINUTE` | `8388608` (8 MiB) | Blob upload bytes per session per minute (token bucket; its burst is this or the largest blob limit, whichever is bigger). Over it an upload is refused with `CODE_RATE_LIMITED`. `0` = unlimited. |
| `-blob-uploads-in-flight-bytes` | `MUMBLE_NEO_BLOB_UPLOADS_IN_FLIGHT_BYTES` | `67108864` (64 MiB) | Declared size of all blob uploads in progress, server-wide; a new upload past it is refused with `CODE_RATE_LIMITED`. `0` = unlimited, otherwise at least the largest blob limit. |
| `-blob-store-max-bytes` | `MUMBLE_NEO_BLOB_STORE_MAX_BYTES` | `1073741824` (1 GiB) | Total size of stored blobs; an upload of new content past it is refused with `CODE_BLOB_TOO_LARGE`. `0` = unlimited. |
| `-blob-gc-age` | `MUMBLE_NEO_BLOB_GC_AGE` | `6h` | Previously published blobs without a current reference (attachments sent in chat, replaced avatars and comments) are deleted once not stored, used, or fetched for this long (Go duration, at least `1m`). Checked hourly. |
| `-guest-avatar-retention` | `MUMBLE_NEO_GUEST_AVATAR_RETENTION` | `720h` (30 days) | A guest's (unregistered key's) avatar is remembered by key and given back when that key connects again; it is forgotten once the guest has not connected for this long (Go duration, at least `1h`), and its blob then goes after `-blob-gc-age`. Checked hourly. Registered users' avatars stay as long as the account does (`-account-retention`). |
| `-guest-avatar-max` | `MUMBLE_NEO_GUEST_AVATAR_MAX` | `1000` | Most guest avatars remembered at once; when a guest sets one past it, the least recently used are forgotten (never refused). With `-max-avatar-bytes` this bounds what guests can keep in the blob store (default about 125 MiB). `0` = no limit. |
| `-max-comment-length` | `MUMBLE_NEO_MAX_COMMENT_LENGTH` | `5000` | User comment and channel description length (1–200000). |
| `-inline-text-threshold` | `MUMBLE_NEO_INLINE_TEXT_THRESHOLD` | `128` | Longer comments/descriptions are sent as a hash and fetched as a blob. |
| `-message-limit` | `MUMBLE_NEO_MESSAGE_LIMIT` | `1` | **Runtime.** Text messages per second per user (token bucket rate, 0–1000). |
| `-message-burst` | `MUMBLE_NEO_MESSAGE_BURST` | `5` | **Runtime.** Text message burst per user (1–10000). |

| `-plugin-message-limit` | `MUMBLE_NEO_PLUGIN_MESSAGE_LIMIT` | `4` | Plugin data messages per second per user. |
| `-plugin-message-burst` | `MUMBLE_NEO_PLUGIN_MESSAGE_BURST` | `15` | Plugin data burst per user (at least 1). |
| `-channel-nesting-limit` | `MUMBLE_NEO_CHANNEL_NESTING_LIMIT` | `10` | **Runtime.** Maximum channel depth (1–1000). |
| `-channel-count-limit` | `MUMBLE_NEO_CHANNEL_COUNT_LIMIT` | `1000` | Maximum number of channels. |
| `-max-listeners-per-channel` | `MUMBLE_NEO_MAX_LISTENERS_PER_CHANNEL` | `0` (unlimited) | Listeners per channel. |
| `-max-listeners-per-user` | `MUMBLE_NEO_MAX_LISTENERS_PER_USER` | `0` (unlimited) | Channels one user may listen to. |
| `-username-regex` | `MUMBLE_NEO_USERNAME_REGEX` | see below | A username must match it entirely. |
| `-channel-name-regex` | `MUMBLE_NEO_CHANNEL_NAME_REGEX` | see below | A channel name must match it entirely. |
| `-default-channel` | `MUMBLE_NEO_DEFAULT_CHANNEL` | `0` (root) | Channel id new users join. |
| `-remember-channel` | `MUMBLE_NEO_REMEMBER_CHANNEL` | `true` | Registered users rejoin their last channel. |

Default name patterns (Mumble's):

```
-username-regex      [ \-=\w\[\]\{\}\(\)\@\|\.]+
-channel-name-regex  [ \-=\w\#\[\]\{\}\(\)\@\|]+
```

Attachments awaiting a message and uploads of inline text share a pending pool of 4,096 blobs and 64 MiB by default. With a finite store, the pending byte limit is the smaller of 64 MiB and one quarter of `-blob-store-max-bytes`, raised if needed to fit one maximum-size attachment or inline text upload. Pending uploads also leave space for one maximum-size avatar or long-text upload, up to one eighth of the store. Exceeding the pending limit returns `CODE_RATE_LIMITED`. Sending an attachment to another connected user releases its pending quota. Pending uploads expire after five minutes. The server reclaims expired uploads every minute and before admitting new content.

## Screen sharing

Sent to clients in `ServerConfig.screen_share`. See
[protocol.md §9](protocol.md#9-screen-sharing).

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-screen-share` | `MUMBLE_NEO_SCREEN_SHARE` | `true` | **Runtime.** Relay screen shares. Off: `ScreenShareStart` fails with `CODE_UNIMPLEMENTED` and video streams are reset. |
| `-max-video-bandwidth` | `MUMBLE_NEO_MAX_VIDEO_BANDWIDTH` | `4000000` | Video bits/s per share, all its client layers together (minimum 100000), with a 1 s burst. Frames over it reset the GOP stream. Clients size their encoder bitrate from it. |
| `-max-video-frame-bytes` | `MUMBLE_NEO_MAX_VIDEO_FRAME_BYTES` | `1048576` (1 MiB) | Largest encoded video frame (16 KiB–16 MiB). |
| `-max-video-width` | `MUMBLE_NEO_MAX_VIDEO_WIDTH` | `1920` | Largest coded width a share may declare (even, 16–7680). |
| `-max-video-height` | `MUMBLE_NEO_MAX_VIDEO_HEIGHT` | `1080` | Largest coded height a share may declare (even, 16–4320). |
| `-max-video-fps` | `MUMBLE_NEO_MAX_VIDEO_FPS` | `30` | Highest frame rate a share may declare (1–60). |
| `-max-screen-shares-per-channel` | `MUMBLE_NEO_MAX_SCREEN_SHARES_PER_CHANNEL` | `2` | Concurrent shares in one channel (at least 1). |
| `-max-share-audio-bandwidth` | `MUMBLE_NEO_MAX_SHARE_AUDIO_BANDWIDTH` | `138000` | Share audio bits/s per share (minimum 16000); the default fits 96 kbit/s Opus with its packet and encryption overhead; excess packets are dropped. |
| `-video-transcode` | `MUMBLE_NEO_VIDEO_TRANSCODE` | `auto` | Add a server-transcoded low layer to every share (`ServerConfig.screen_share.transcode`): the smallest client layer re-encoded by an `ffmpeg` child process at 100–400 kbit/s, started only while a viewer that no client layer fits needs it. `auto`: on when `-ffmpeg` resolves at startup; `on`: startup fails when it does not; `off`: never. |
| `-ffmpeg` | `MUMBLE_NEO_FFMPEG` | `ffmpeg` | The ffmpeg binary for `-video-transcode`: a name looked up in `PATH`, or a path. |
| `-video-transcode-max` | `MUMBLE_NEO_VIDEO_TRANSCODE_MAX` | `4` | Most transcoders running at once in the whole server (at least 1); past it a viewer that needs one stays on the smallest client layer at its lowest temporal layer. |

## Camera video

Sent to clients in `ServerConfig.camera`. See
[protocol.md §12](protocol.md#12-camera-video). A camera is independent of
a screen share (a user may have both live); its limits are its own. The
defaults suit webcams: 1280×720 at 30 fps, 2 Mbit/s for all of a camera's
layers, 16 cameras per channel.

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-camera` | `MUMBLE_NEO_CAMERA` | `true` | **Runtime.** Relay camera video. Off: `CameraStart` and `CameraWatch` fail with `CODE_UNIMPLEMENTED`, camera streams (`0x05`) are reset, and turning it off at runtime ends every live camera. |
| `-max-camera-bandwidth` | `MUMBLE_NEO_MAX_CAMERA_BANDWIDTH` | `2000000` | Video bits/s per camera, all its client layers together (minimum 100000), with a 1 s burst. Frames over it reset the GOP stream. Each viewer's queue holds about 2 s of it. |
| `-max-camera-frame-bytes` | `MUMBLE_NEO_MAX_CAMERA_FRAME_BYTES` | `262144` (256 KiB) | Largest encoded camera frame (16 KiB–16 MiB). |
| `-max-camera-width` | `MUMBLE_NEO_MAX_CAMERA_WIDTH` | `1280` | Largest long side of a camera's coded size (even, 16–3840). Either orientation: an upright 720×1280 phone camera fits 1280×720. |
| `-max-camera-height` | `MUMBLE_NEO_MAX_CAMERA_HEIGHT` | `720` | Largest short side (even, 16 to `-max-camera-width`). |
| `-max-camera-fps` | `MUMBLE_NEO_MAX_CAMERA_FPS` | `30` | Highest frame rate a camera may declare (1–60). |
| `-max-cameras-per-channel` | `MUMBLE_NEO_MAX_CAMERAS_PER_CHANNEL` | `16` | Concurrent cameras in one channel (1–64; 64 is also the most cameras one `CameraWatch` names). |
| `-camera-transcode` | `MUMBLE_NEO_CAMERA_TRANSCODE` | `true` | Add a server-transcoded low layer to cameras whose smallest client layer is larger than 320×180 (`ServerConfig.camera.transcode`). Needs the screen share transcoder: `-video-transcode` on, or auto with a usable `-ffmpeg`. |
| `-camera-transcode-max` | `MUMBLE_NEO_CAMERA_TRANSCODE_MAX` | `4` | Most camera transcoders running at once in the whole server (at least 1 with `-camera-transcode`), apart from `-video-transcode-max`, so a camera grid cannot take the screen shares' transcoders. |

## Client suggestions

Sent to clients in `ServerConfig`.

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-allow-recording` | `MUMBLE_NEO_ALLOW_RECORDING` | `false` | **Runtime.** Allow clients to record. |
| `-suggest-positional` | `MUMBLE_NEO_SUGGEST_POSITIONAL` | `false` | Suggest positional audio. |
| `-suggest-push-to-talk` | `MUMBLE_NEO_SUGGEST_PUSH_TO_TALK` | `false` | Suggest push-to-talk. |

## Classic Mumble clients

Stock Mumble clients connect through a gateway inside the server; their
audio is decrypted by the server, so it is not end-to-end encrypted. See
[mumble-classic.md](mumble-classic.md).

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-mumble-classic` | `MUMBLE_NEO_MUMBLE_CLASSIC` | `true` | Accept classic Mumble clients (1.3 to 1.5). `false` closes the port. |
| `-mumble-classic-listen` | `MUMBLE_NEO_MUMBLE_CLASSIC_LISTEN` | `:64738` | host:port for them: TLS control (TCP) **and** voice (UDP), the same number. Uses the HTTPS listener's certificate unless the next two are set. |
| `-mumble-classic-tls-cert` | `MUMBLE_NEO_MUMBLE_CLASSIC_TLS_CERT` | | PEM certificate chain for the classic port only, reloaded on change. Give it the certificate a murmur you replace used to serve, so desktop clients that accepted it are not asked again. |
| `-mumble-classic-tls-key` | `MUMBLE_NEO_MUMBLE_CLASSIC_TLS_KEY` | | PEM private key for `-mumble-classic-tls-cert`. |

## Logging and development

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-log-level` | `MUMBLE_NEO_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `-log-format` | `MUMBLE_NEO_LOG_FORMAT` | `text` | `text` or `json` (logs go to stderr). |
| `-web-dir` | `MUMBLE_NEO_WEB_DIR` | embedded build | Serve the web client from this directory (e.g. `../web/dist`) instead of the copy embedded at build time. |

## Actions

These do something other than serve and have no environment variable.

| Flag | Meaning |
|---|---|
| `-version` | Print the version and commit, and exit. |
| `-healthcheck` | Request `https://<listen address>/healthz` (an unspecified host becomes 127.0.0.1; the certificate is not verified) and exit 0 if it answers 200. It reads the same `MUMBLE_NEO_*` environment as the server, which is what the container's `HEALTHCHECK` relies on. |

### Offline admin subcommands

`mumble-neo admin` works straight on `<data-dir>/neo.db` (`-data-dir` or
`MUMBLE_NEO_DATA_DIR`), without a running server:

| Command | Meaning |
|---|---|
| `mumble-neo admin grant <fingerprint> [-name NAME]` | Register the identity (as `NAME`, required when the key is not registered yet) and add its account to the root channel's `admin` group. This is an ordinary, editable group membership, the same thing the bootstrap token grants -- not the immutable superuser of `-admin-fingerprints`. |
| `mumble-neo admin users` | List registered users: id, name, key count, whether they are in root's `admin` group, and last seen. |
| `mumble-neo admin settings` | List the [runtime settings](#runtime-settings) an admin changed: flag, protocol field, stored value. |
| `mumble-neo admin settings -reset NAME,...` | Forget stored runtime settings, by flag (`max-users`) or field (`max_users`) name, or `all`, so they follow their flags again. |

They change or read the database only: a running server keeps its in-memory
ACLs and settings, so run `grant` or `settings -reset` while the server is
stopped, or restart it afterwards.
The fingerprint is the 64-hex-character identity fingerprint shown in the
client's identity dialog (colons are accepted).

## Runtime settings

The settings marked **runtime** above can be changed by a server admin
(anyone with Write in the root channel: the root `admin` group, an
`-admin-fingerprints` superuser) from the web client while the server
runs, with `ServerConfigSet` ([protocol.md](protocol.md#server-settings)):

| Flag | Protocol field |
|---|---|
| `-server-name` | `server_name` |
| `-max-users` | `max_users` |
| `-registered-only` | `registered_only` |
| `-max-bandwidth` | `max_bandwidth` |
| `-allow-recording` | `allow_recording` |
| `-screen-share` | `screen_share_enabled` (the other `-max-video-*`/share flags stay flag-only) |
| `-text-message-length` | `text_message_length` |
| `-max-attachment-bytes` | `max_attachment_bytes` |
| `-max-avatar-bytes` | `max_avatar_bytes` |
| `-message-limit` | `message_limit` |
| `-message-burst` | `message_burst` |
| `-channel-nesting-limit` | `channel_nesting_limit` |
| `-welcome-text` (and `-welcome-text-file`) | `welcome_text` (at most `-max-comment-length` bytes) |
| `-camera` | `camera_enabled` (the other camera flags stay flag-only) |
| `-max-registered-users` | `max_registered_users` |

Precedence, highest first:

1. a value an admin set, stored in `neo.db` (table `config`, keyed by flag
   name, in flag syntax);
2. the flag or its `MUMBLE_NEO_*` variable;
3. the default.

So a flag sets the value of a fresh server, and of every setting no admin
ever changed; changing the flag later does not override what an admin
stored. A change applies to everyone at once, without a restart (what that
means per setting, e.g. that a lower user limit does not disconnect anyone,
is in [protocol.md](protocol.md#server-settings)), and survives restarts. A
stored value that no longer fits the flags at start (say
`-blob-uploads-in-flight-bytes` was lowered below a stored attachment
limit) is ignored with a warning in the log, and the flag's value is used;
it stays stored.

**Going back to the flag.** A stored value is cleared, so the setting
follows its flag again:

- from the web client: the reset of a setting on the admin page
  (`ServerConfigSet.reset_fields`), live;
- offline: `mumble-neo admin settings -reset max-users` (or `-reset all`),
  then restart the server; `mumble-neo admin settings` lists what is
  stored.

## Fixed values

Not configurable, listed for operators:

| What | Value |
|---|---|
| QUIC and relay idle timeout / keepalive | 30 s / 10 s |
| Session without any control message | removed after 60 s (`TIMEOUT`); clients ping every few seconds |
| Handshake deadlines | Hello within 5 s, Authenticate within 10 s |
| WebTransport CONNECTs and relay upgrades per client IP (one shared bucket) | 2/s, burst 10 (HTTP 429 beyond) |
| Sessions still in the handshake | 100 (HTTP 503 beyond) |
| Control frame | 256 KiB |
| Voice datagram | 1000 bytes (larger frames use the fallback stream) |
| Concurrent blob streams per session | 4 |
