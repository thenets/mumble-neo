# Classic Mumble clients

mumble-neo accepts the stock Mumble desktop and mobile clients (1.3, 1.4,
1.5 and compatible apps) next to its own web client. They connect to their
usual port, talk and listen over UDP (or over TCP when UDP is blocked), and
share channels, chat and whispers with neo users.

It is **on by default**. Turn it off with `-mumble-classic=false`.

It works in that direction only: the gateway lets Mumble clients into a
mumble-neo server. mumble-neo's own clients speak its own protocol and cannot
connect to a Mumble server (murmur), and the server does not connect to one.

## Ports and flags

| Port | Protocol | Serves |
|---|---|---|
| 64738/tcp | TLS + the Mumble control protocol | the classic client's connection; voice through the TCP tunnel when UDP does not work |
| 64738/udp | Mumble UDP (OCB2-AES128) | voice, UDP pings, server-browser pings |

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `-mumble-classic` | `MUMBLE_NEO_MUMBLE_CLASSIC` | `true` | Accept classic Mumble clients. |
| `-mumble-classic-listen` | `MUMBLE_NEO_MUMBLE_CLASSIC_LISTEN` | `:64738` | host:port for them, TCP and UDP (the same number). |
| `-mumble-classic-tls-cert`, `-mumble-classic-tls-key` | `MUMBLE_NEO_MUMBLE_CLASSIC_TLS_CERT`, `_KEY` | | A certificate for this port only (default: the HTTPS one). Replacing a murmur? Export its certificate and key and pass them here: Mumble clients remember the server certificate they accepted and warn when it changes. |

Publish and open **both** protocols on that port (the container:
`-p 64738:64738/tcp -p 64738:64738/udp`; see [deployment.md](deployment.md)).
Without the UDP rule classic clients still work, with voice in the TCP
tunnel, where loss delays audio instead of dropping a frame.

The TLS certificate is the HTTPS listener's: the long-lived self-signed
development certificate in `data/tls/` (a Mumble client asks once whether to
trust it), the `-tls-cert` files, or the ACME certificate (verified by the
client like any other; with ACME, a client that connects by IP address
without a server name gets the first `-acme-domains` name's certificate).

In the Mumble client: *Add New Server*, the server's host name, port 64738,
your name, and the server password if there is one.

## Security: classic users are not end-to-end encrypted

A classic client cannot do neo's end-to-end encryption, so the server does it
on its behalf (see [e2ee.md](e2ee.md) section 1):

- audio **to and from a classic user** is decrypted and encrypted by the
  server process, which could therefore listen to it;
- every neo sender whose audience includes a classic user encrypts for the
  server's bridge too, so with a classic user in a channel, the server can
  hear that whole channel (and the whispers, links and listens that reach
  the classic user);
- audio among neo clients only, in audiences without a classic user, stays
  end-to-end encrypted.

The server says so honestly: classic sessions carry `UserState.bridged`, and
the web client shows a *Classic* badge on them and warns in the channel and
in the encryption details when one is in your audience. A malicious server
could hide the flag, but it could also add invisible listeners (e2ee.md
section 1); the flag protects users of an honest server. An admin who wants
every conversation end-to-end encrypted turns classic clients off. The log
says it at start (level warn) whenever they are on.

On the classic side, the control connection is TLS and voice is Mumble's
OCB2-AES128, exactly as with murmur.

## Identity

Mumble's identity is the client's TLS certificate (usually self-signed,
created by the client on first start). The server keeps one neo identity
(a P-256 key) per certificate, keyed by the certificate's SHA-1 hash as
Mumble shows it, in the database (`classic_identities`). So a classic user:

- has a stable neo fingerprint across reconnects, shown to everyone as with
  any neo user (Mumble shows it in place of the certificate hash);
- can be registered (*Register* in the Mumble client), made admin, kicked
  and banned like anyone; a ban covers that certificate (and address);
- connecting again with the same certificate replaces the older session.

A client without a certificate is a guest: a fresh identity per connection,
which cannot register itself (the Mumble client is told it needs a
certificate). Back up the data directory: losing `classic_identities` gives
every classic user a new fingerprint (and loses their registrations).

The Mumble `Authenticate` password is the server password (`-server-password`),
and Mumble access tokens are neo access tokens (`#token` groups).

## Audio

Opus only, as every Mumble client since 1.2.4 sends. CELT and Speex packets
are dropped.

- **Classic → neo.** A Mumble client sends one Opus packet per 10, 20, 40 or
  60 ms ("Audio per packet" in its settings; 20 ms by default in recent
  clients), mono, at a constant bitrate. Neo receivers accept only 20 ms
  packets, so the server normalises each classic speaker's stream
  (`internal/opusnorm`): a 20 ms packet passes through byte for byte; a
  40 or 60 ms packet of 20 ms frames is split without decoding; anything
  else (10 ms, SILK 40/60 ms, stereo) is decoded and re-encoded into 20 ms
  packets at the bitrate the client sends (constant bitrate, capped to what
  fits the server's limit). Lost packets are concealed. libopus runs as
  WebAssembly under wazero, so the server binary stays static (no cgo); a
  re-encoded speaker costs about 1 % of a core, a 20 ms one nothing. The
  classic client is never told any of this: everything it sends is
  accepted.
- **Neo → classic.** The 20 ms Opus packets go to the classic client
  unchanged; Mumble plays them whatever its own packet size.
- **Bandwidth.** The classic client is told a `max_bandwidth` such that its
  bitrate, plus Mumble's own estimate of the packet overhead, matches what
  the server's voice router charges for the same audio with neo's
  encryption overhead (`-max-bandwidth` 82000 tells Mumble 71200, and its
  20 ms bitrate fits 56 kbit/s).
- **UDP and the tunnel.** Packets use the format of the client's version:
  the protobuf format from 1.5 on, the legacy one before (the server
  announces 1.5). A client's UDP address is learnt as murmur learns it (by
  trying the keys of the connections from the same IP). Voice goes to a
  client over UDP while its UDP works, and through the TCP tunnel from the
  moment it sends anything through the tunnel, until it sends voice over
  UDP again (murmur's rule). Mumble clients fall back to the tunnel by
  themselves when UDP pings stop coming back.
- **Talk spurts.** The terminator flag (or 300 ms of silence when it is
  lost) ends a spurt on the neo side. Neo's terminator becomes Mumble's.
- **Positional audio** positions cross both ways (sealed for neo, in the
  clear for Mumble, as Mumble sends them).

## What works

- Connecting, with or without a certificate, password, access tokens;
  refusals as Mumble rejects (wrong password, name in use, invalid name,
  server full, banned, registered only).
- Staying connected: TCP pings answered with the UDP statistics, UDP pings
  echoed, the encryption resynchronised both ways when the IVs drift;
  a classic client silent for 30 s on TCP (murmur's default) is dropped; the
  bridge keeps its neo session alive by itself.
- The channel tree with links, users with their state, the welcome text,
  permissions (PermissionQuery), server limits; every change live. When an
  admin changes a server setting from the web client, the classic client
  gets a new ServerConfig (message length, user limit, recording,
  bandwidth, and the welcome text, which it shows); the server name has
  no classic equivalent. Classic clients cannot change settings.
- Voice both ways over UDP or the TCP tunnel; whispers and shouts
  (VoiceTarget: sessions, channels, links, children, groups), listening to
  channels, server loopback.
- Moving between channels (yourself, or others with Move), self-mute and
  self-deafen, server mute/deafen, priority speaker, recording flag,
  comments (short ones; see below), text messages to users, channels and
  trees (Mumble's HTML and neo's Markdown are translated both ways; inline
  images become "[image]"), creating, editing, linking and removing
  channels, registering, kicking and banning. A refused request gets the
  matching PermissionDenied.
- Server-browser pings (version, users, limits), rate limited per address.

## Not supported (yet)

- Admin dialogs: ACL editing, the ban list and the registered user list
  answer "not available to classic clients"; use the web client.
- User statistics (the Mumble *Information* dialog) and user lookups
  (`QueryUsers`) get no answer.
- Avatars (textures), long comments and channel descriptions (sent by hash
  on neo), and plugin data are not bridged; attachments show as a note.
- Screen sharing stays neo only.
- Context actions (server-side menu entries) do not exist.

## How it works

Each classic connection runs a neo client inside the server
(`server/internal/mumble/bridge`): the TLS connection is translated message
by message into neo's protocol, over an in-process pipe to the ordinary
session layer, which treats it like a browser's session except for the
`bridged` flag. ACLs, rate limits, bans, the voice router and its bandwidth
limits apply unchanged. The bridge runs neo's end-to-end encryption state
machine (`internal/e2ee/client`) for the classic user: it verifies peers,
distributes and rotates sender keys, and seals and opens frames. One UDP
socket serves every classic connection. The Mumble wire format is in
`internal/mumble/mumblewire`, the UDP encryption in
`internal/mumble/cryptstate`.

The handshake: TLS (10 s), then Version and Authenticate (15 s), then the
neo join (15 s); at most 100 connections in that phase at once and 2 new
connections per second per IP (burst 10), as for neo sessions.

Tests: `go test ./internal/mumble/...` (translation, text, UDP matching) and
the classic tests of `make integration` (`test/integration/classic_test.go`:
a scripted classic client, `internal/mumble/classictest`, proven against
murmur, with neo clients running real end-to-end encryption).
