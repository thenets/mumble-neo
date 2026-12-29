# Architecture

How the server, the web client and the native apps fit together, and where
each part lives in the repository.

## How it works

```
browser (web client)                            mumble-neo (one Go binary, :8443)
  React UI ── main thread                         TCP  HTTPS: the web page, /healthz, /api/v1/info
  AudioContext + worklets ◄─ MessagePort ─►       UDP  HTTP/3 + WebTransport at /neo/v1
  engine worker                                        control stream (protobuf)
    WebTransport session ════════ QUIC ═════════►      voice datagrams (Opus)
    (fallback: WebSocket ──── TCP ─► /neo/v1/ws)       blob streams (avatars, comments, attachments)
    WebCodecs Opus encoder / decoders
                                                   state actor ─► voice router (lock-free hot path)
                                                   SQLite in <data-dir>/neo.db
```

- **One transport.** Everything rides one QUIC connection per browser, opened
  with WebTransport: a control stream (length-delimited protobuf), voice as
  QUIC datagrams (with a stream fallback), and short-lived streams for blobs.
  No WebRTC, no TURN.
- **A relay when UDP cannot get through.** If QUIC cannot reach the server
  (UDP blocked, a TCP-only reverse proxy, a browser without WebTransport),
  the client carries the same session over one WebSocket on the page's own
  HTTPS origin (`/neo/v1/ws`), which passes through any HTTPS proxy. QUIC is
  always tried first; the relay is a fallback, not a second protocol.
- **One server.** The Go server owns all state: channels, users, ACLs, groups,
  registrations, bans, blobs. A single actor goroutine applies every change
  and publishes an immutable routing snapshot; the voice path forwards Opus
  payloads from it without locks or decoding.
- **The web page is the reference client.** Opus is encoded and decoded
  with WebCodecs in a worker; playback runs in an AudioWorklet with an
  adaptive jitter buffer and packet loss concealment. The desktop shell
  loads the server's page. The native apps speak the same protocol through
  libneo, with the Rust implementation on Android ([docs/libneo.md](libneo.md)).
- **Identity is a key pair.** Each browser keeps a non-extractable ECDSA P-256
  key (WebCrypto, IndexedDB) and signs the handshake with it. There are no
  accounts or passwords to create; registering binds a name to the key, and a
  link code adds another device's key to the same account.

The wire contract is [docs/protocol.md](protocol.md), with the schema in
[`proto/neo/v1/neo.proto`](../proto/neo/v1/neo.proto).

## Layout

```
proto/neo/v1/neo.proto        the wire schema (make proto regenerates Go and TS; committed)
proto/mumble/                 Mumble's own protos, for the classic client gateway
server/                       Go module github.com/thenets/mumble-neo/server
  cmd/mumble-neo/             flags and environment -> internal/app
  internal/app/               Run: certificates, HTTPS + HTTP/3 listeners, the backend
  internal/transport/         HTTP/3 + WebTransport server, Origin check, stream demux
  internal/session/           per-connection handshake, control/voice/blob streams
  internal/state/             the state actor: every command handler
  internal/voice/             immutable routing snapshot and the datagram router
  internal/acl/               permission engine (a port of murmur's ACL/group rules)
  internal/mumble/            the gateway for stock Mumble clients (wire format, OCB2, bridge)
  cmd/libneo/                 the former Go C library of the native apps, kept as a reference (core/ replaced it)
  internal/store/             Store interface, sqlite and in-memory implementations
  internal/certs/             dev, rotating QUIC, file and ACME certificates
  internal/web/               the embedded SPA, /healthz, /api/v1/info
  internal/{wire,identity,model,config,pb,opus,ratelimit}/
  internal/{neoclient,neotest,netimpair,voiceprobe}/   test client, harness, impairment relay, probe frames
  test/integration/           the Go integration suite
  web/dist/                   the web build embedded by go:embed (filled by make server)
web/                          the web client (Vite, React, TypeScript)
  src/net/                    framing, datagrams, WebTransport session, identity, blobs
  src/audio/                  capture/playback worklets, jitter buffer, gate, codecs
  src/engine/                 the worker that wires net + audio
  src/state/ src/components/  UI state and React components
  integration/                browser end-to-end suites
desktop-tauri/                a desktop shell around the server's page in Tauri 2 (Rust, the system web view; macOS first)
macos/                        the native macOS app (SwiftUI, Swift audio, libneo: the Rust core in core/)
ios/                          the native iPhone app (an xcodegen project over macos/'s Swift package)
dotnet/                       the .NET projects the Windows and Linux apps share (core, audio, video, native bindings, updates)
windows/                      the native Windows app (WinUI 3, C# on .NET 9, WASAPI, libneo.dll); windows/vm/ its test VM
linux/                        the native Linux app (GTK 4 + libadwaita, C#); linux/vm/ its test VM
android/                      the native Android app (Kotlin, Compose, Rust JNI and media)
design/                       design system, prototypes and the app art every native app uses (design/icons/)
docs/                         deployment, configuration, protocol, CI, the apps, releases
scripts/dev-restart.sh        what make dev runs
```
