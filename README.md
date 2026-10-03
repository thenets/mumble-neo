# mumble-neo

A browser-based client for the [Mumble](https://mumble.info) voice protocol,
aimed at the UX Mumble's own clients never got close to.

Status: **proof of concept.** See [Progress](#progress) below.

## What this is

Mumble's protocol is TLS/TCP for control and UDP for voice. Browsers cannot open
raw TCP or UDP sockets, so no amount of WebAssembly changes the fact that
*something* has to translate between WebRTC/QUIC in the browser and Mumble's wire
format on the wire. mumble-neo's answer is deliberately boring:

- a **Mumble server** (murmur) started locally, untouched;
- a **single Go binary** that speaks the Mumble protocol as a client, serves the
  web UI, and bridges audio between the browser and the server;
- a **TypeScript + React** frontend that runs entirely in the browser.

The gateway never decodes or re-encodes audio. Opus payloads move through
untouched in both directions, so there is no libopus dependency, no transcoding
CPU, and no extra latency.

```
browser                     gateway (one Go binary)              murmur
  │  WS  /ws            roster, chat, signaling                    │
  │◄──────────────────────► hub                                    │
  │  Opus in RTP     ┌──► voicemap (speaker → audio slot)          │
  │  (N tracks)      │                                            │
  │                   └──► transport ──► internal/mumble ──UDP────► │ voice (OCB2-AES128)
  │                            │                            ─TCP──► │ control (protobuf)
  └─ Opus payload passthrough                                       │
```

## Quick start

```sh
make server     # terminal 1: murmur on :64738
make web        # build the frontend (required once, and after frontend changes)
make gateway    # terminal 2: build and run the single binary on :8080
./gateway/bin/mumble-neo-gateway
```

Or, for frontend work, run the gateway in dev mode alongside Vite:

```sh
make run        # gateway serving the API, frontend from disk
make web-dev    # Vite on :5173 with hot reload, proxying to the gateway
```

Then open <http://localhost:8080>. Guests connect with any username and no
password.

### Container image

A public image is published to Harbor, so there is nothing to build:

```sh
docker pull quay.io/dednets/mumble-neo
```

| Tag | What it is |
|---|---|
| `latest` | the newest build of `main` |
| `1.2.3` | the release tagged `v1.2.3` |
| `65fb69d` | a specific commit, by short SHA |

It is the gateway with the frontend embedded, on distroless (amd64, about 8 MB
compressed), running as a non-root user with its state in the `/data` volume.
Pin a release or a SHA in production; `latest` moves with every merge.

```sh
docker run -d -p 127.0.0.1:8080:8080 -p 20000:20000/udp \
  -e MUMBLE_NEO_MUMBLE=mumble.example.com:64738 \
  -e MUMBLE_NEO_ICE_PUBLIC_IP=<the host's IP> \
  -v mumble-neo:/data quay.io/dednets/mumble-neo
```

Browsers need HTTPS in front of it for the microphone, and voice needs the UDP
port reachable; [docs/deployment.md](docs/deployment.md) walks through both,
including an all-in-one setup with single sign-on. CI publishes the image on
every push to `main` and every `v*` tag ([docs/ci.md](docs/ci.md)).

### One binary

`make gateway` produces a single self-contained executable: the frontend is
embedded with `go:embed`, so there is no asset directory, no runtime path to
configure and no second process. Verified by copying it to an empty directory
and running it there.

Note that `go:embed` resolves relative to the Go package, so the Makefile copies
`web/dist` into `gateway/web/dist` before building. That is deliberate: it keeps
`web/dist` as the frontend's own output rather than pointing Vite outside its
project root.

### Ports

| Port | Purpose |
|---|---|
| 64738/tcp+udp | Mumble control and voice (the dev murmur) |
| 8080/tcp | gateway: web UI, `/ws` signaling, `/healthz` |
| 20000/udp | suggested single ICE port for `-ice-udp-port` (the image default) |
| 20000-21000/udp | or an ICE range for `-ice-port-min`/`-ice-port-max` |

Requirements:

| Tool | Version | Notes |
|---|---|---|
| Go | 1.24+ | `go.mod` targets 1.27 |
| Node.js | 20+ | build-time only; not needed at runtime |
| mumble-server | 1.5.x | `sudo apt-get install -y mumble-server` |

## Why there is a gateway at all

Because browsers cannot open raw sockets. This is worth stating plainly because
it is the single most common misreading of "a web client for Mumble":

- The control channel is TLS over TCP. A browser has no TCP.
- Voice is UDP with mandatory AES-OCB2 encryption. A browser has no UDP, and no
  crypto API that matches Mumble's framing.

Upstream Mumble has no WebRTC support (the `webrtc` protobuf field that
[mumble-web-proxy](https://github.com/Johni0702/mumble-web-proxy) relies on
lives in a fork). So the translation has to live in a process we control.

The gateway is not a "backend" in the service sense: it holds no user database,
needs no accounts, calls no third-party API, and can run on the same machine as
the browser.

## Protocol notes

Things that are easy to get wrong, recorded here because they cost us time:

- **TCP tunnelling is alive, and the stub that says otherwise is a trap.**
  `Server::msgUDPTunnel` is an empty handler, but murmur 1.5 dispatches a
  tunnelled voice packet (control message type 1) *before* the protobuf handlers
  run, so the stub is never reached. The body is the same plaintext audio packet
  a datagram carries, unencrypted and not wrapped in `MumbleProto.UDPTunnel`.
  The gateway uses UDP when it can and falls back to the tunnel when UDP to the
  server is blocked, as the desktop client does; without that fallback a
  TCP-only network gives a session where everything works except that nobody
  hears anybody. See `gateway/internal/mumble/tunnel.go`.
- **UDP crypto is mandatory and server-initiated.** `ServerUser.cpp` hardcodes
  `CryptStateOCB2`, so every UDP packet is AES-128-OCB2. The client never
  negotiates it: during authentication murmur calls `genKey()` and sends
  `CryptSetup{key, server_nonce, client_nonce}` unprompted. We encrypt with the
  field it calls *client*_nonce and decrypt with *server*_nonce, which reads
  backwards. Only the low byte of the nonce crosses the wire, so the receiver
  rebuilds the rest from its own counter, which is how loss and reordering are
  detected. See `gateway/internal/mumble/udp.go` and `cryptstate/`.
- **The server never decodes audio.** Clients encode Opus and the server relays
  it. So bitrate and frame size are entirely our choice, announced in
  `UserState`.
- **Mumble's `seq` is not an RTP sequence number.** It counts 10 ms audio units,
  so the timestamp step is 480 samples per unit, not per packet.

## Multiple people talking at once

Mumble produces one Opus stream per talking user; a browser renders one Opus
stream per RTP stream. Something has to map one onto the other, and the obvious
answer is wrong.

**Bitstream multiplexing does not work.** Opus supports at most two channels per
stream (RFC 6716 Table 2), there is no channel-mapping table, and RFC 6716
§11.2 describes packing several streams into one packet as a *transport-layer*
framing concern with explicit length fields — precisely because the codec cannot
do it itself. Concatenating three speakers' Opus packets into one RTP payload
hands the browser's decoder a single oversized packet, which it decodes as one
stream. The result is noise, not three voices.

What we do instead is negotiate a fixed number of independent audio tracks up
front (`-slots`, default 4) and assign one speaker to each
(`internal/voicemap`). Each track carries exactly one speaker's untouched Opus
frames. No decoding, no codec dependency, no renegotiation when speakers change,
and the browser's own jitter buffer and PLC handle each voice independently.

The cost is honest: a fifth simultaneous speaker evicts the one who spoke
longest ago. For a proof of concept that is the right trade against shipping an
Opus encoder in the gateway, which would mean cgo, a licence question around
Pion's GPL decoder, extra CPU, and extra latency.

## Choosing a server

The gateway can front any number of Mumble servers, and a browser picks one per
session. That choice travels in the greeting, not in a URL, because the gateway
matches a server id against its own list and ignores any address for a server it
recognises — a page cannot substitute its own password for a known server.

```sh
# Offer two named servers, and let people type anything else.
./gateway/bin/mumble-neo-gateway -servers "Public=mumble.example.com,Work=10.0.0.5:6474"
```

```
-servers            comma separated name=host:port offered in the UI
-allow-any-server   let browsers type any address (default true)
-mumble / -password the default server, when -servers is not used
```

The UI shows configured servers as a list with their addresses, plus a free-form
field. A bare hostname is fine: the port defaults to 64738, a pasted
`mumble://` scheme is stripped, and a bare IPv6 literal is accepted. A deep link
preselects a server: `?server=Work` or `?address=someone.example.org`.

A configured server with **no** stored password takes the one the browser
sends. That is how a public gateway fronts a password-protected server without
holding the password itself, which would let in anyone who can load the page. A
stored password is still never overridden.

Two deliberate choices:

- **A wrong password says so.** Mumble's reject reason is passed through, so you
  get "Invalid server password" rather than a wrapped error string.
- **Arbitrary servers are allowed by default**, because that is what makes this a
  general Mumble client rather than a front end for one server, and it is what
  Mumble's own client does.

**`-allow-any-server` is an SSRF primitive.** Anyone who can reach the gateway can
make it open a connection to any `host:port` it can see, including internal ones
that the gateway can reach but they cannot. The gateway logs a warning at
startup when it is on. Set it to `false` to restrict the client to the configured
list. Given that the gateway has no authentication of its own, treat an
LAN-exposed gateway as a trusted network either way.

## Sessions

Each browser gets its **own** Mumble client, not a shared one. That costs a TCP
and a UDP connection per user and buys three things that matter more: the roster
shows real users instead of one gateway-shaped entry, mute/deafen/channel changes
behave the way every other Mumble client expects, and the whole thing
interoperates with stock desktop clients with no special cases. Multiplexing many
browsers over one Mumble identity was the alternative and was rejected for
exactly those reasons.

## Layout

```
server/          dev murmur config + up.sh
gateway/
  internal/mumble/       Mumble protocol client (the risky code)
  internal/transport/    browser<->gateway transport interface + impls
  internal/opusmux/      multi-speaker Opus framing
  internal/hub/          roster and chat fanout
web/             TypeScript frontend
  src/settings/          persisted preferences, and the voice-activity gate
design/          design-system package + the two UI prototypes
scripts/         dev-restart.sh — rebuild the frontend and restart the gateway
```

## Settings

The app has a settings page, reachable from the ⚙ control in the voice bar. It
is a full-surface page: the channel rail and the roster are both absent, and the
left column becomes a table of contents for the sections themselves.

Preferences persist to one namespaced `localStorage` key with a schema version.
A payload from another version is discarded wholesale, and every individual field
is coerced on load, so a hand-edited or half-written value falls back to its
default instead of propagating `undefined` into the audio path. Server passwords
live under a separate key so clearing preferences does not silently keep one.

| Setting | Backing implementation |
| --- | --- |
| Mic activation (VAD / PTT / PTT+mute) | `web/src/settings/vad.ts` — `AnalyserNode` on the captured track, RMS→dBFS, hysteresis plus a hangback timer, so the gate neither chatters nor cuts you off mid-sentence. **Defaults to voice activity.** Push to talk was this app's first and only mode and stayed the default when the gate landed, which made "hold a key nobody has been told about" the first thing every new deployment asked of its users |
| Open threshold (−45 dBFS), hold open, release after | Read by the gate at sample time, so retuning never restarts the `AudioContext`. The default is measured: an ordinary voice presents about −34 dBFS RMS at the capture once the browser's gain control has settled, so a threshold above that closes the gate on ordinary speech and leaves RTP flowing with silence in it |
| Input / output device | `Voice.setInputDevice` before capture; `Voice.setOutputDevice` via `HTMLMediaElement.setSinkId` |
| Push-to-talk key | Replaces a previously hardcoded `Space` |
| Display name, default server | Prefilled on the join screen |

Two rows are read-only and read from the session rather than stored: `Transport`
and `Audio slots` are the gateway's. A stored copy could contradict what the
gateway actually negotiated, and that mismatch is silent — audio slots simply
stop arriving.

The gate watches a **clone** of the captured track rather than the track itself.
That is not a detail: a disabled track renders silence, so a gate that both
observes and disables the same track starves its own input the moment it closes,
and can never open again. RTP keeps flowing in that state, carrying silence, which
is indistinguishable from a broken microphone. A clone shares the device and the
browser's own processing but has its own enabled flag, so the gate keeps watching a
microphone it has switched off.

### Not implemented: whisper to a channel

It appears as a read-only row marked *not available*, rather than as a control
that would not work. Whisper is a server-side concept in Mumble — the server
attenuates a target channel for the sender — and this client cannot implement it:
the four audio slots arrive unattributed, because `WireUser` carries no
speaker-slot field and the gateway's `voicemap` assigns slots without telling the
browser who is in them. It needs a gateway change first, emitting the
slot-to-session mapping in the roster.

## Responsive layout

Three tiers. The roster is the first thing worth losing and the last worth
losing, so it leaves the grid at 1100px and becomes a drawer; the rail carries
navigation and survives to 860px.

| Width | Change |
|---|---|
| ≤ 1100px | Member list becomes a drawer from the right, opened by a header toggle |
| ≤ 900px | Rail narrows 240 → 200px |
| ≤ 860px | Rail becomes a drawer from the left |
| ≤ 560px | Tighter padding, `40px`→`32px` avatar column, topic and occupancy hidden, touch targets 44px |

Off-canvas panels are `inert` while closed, so they are out of the tab order and
not merely invisible. Escape and the scrim both dismiss them.

## Transports

The browser hop is an interface, so a second implementation can be added without
touching the Mumble client.

| | WebRTC (default) | WebTransport |
|---|---|---|
| Reaches client behind NAT | ICE + STUN/TURN | no TURN, so worse |
| Survives UDP-blocked networks | TURN over TCP/443 | fails hard |
| Passes DPI as ordinary HTTPS | no, DTLS-SRTP is fingerprintable | yes |
| Ports needed | HTTPS + WS + ICE range | one UDP/443 |
| Opus handling | built in | WebCodecs |

## Progress

Phases, in the order they were built:

| Phase | Scope | State |
|---|---|---|
| 0 | Toolchain, murmur running locally | done |
| 1 | Mumble control channel (auth, roster, chat) | done |
| 2 | Voice: UDP + OCB2 crypto + Opus | done |
| 3 | `transport.Transport` + WebRTC (Pion) + signaling | done |
| 4 | Multi-speaker audio (voice slots) | done |
| 5 | Discord-grade React UI | done |
| 6 | Single binary, `go:embed`, Makefile | done |
| 7 | WebTransport (QUIC) transport | **not started** — see below |

## Testing

```sh
make test            # Go unit tests; fast, skips what needs a server
make test-race       # the same under the race detector
make integration     # end-to-end: real murmur, real gateway, real WebRTC peers
make integration-race
make e2e-real        # two real browsers, each with its own audio fixture
make e2e-default     # two real browsers, a first-time user on the shipped defaults
make e2e-speaker     # record a real audio output and prove what was played
make test-pocketid   # a real Pocket ID in docker, signed into from a real browser
make e2e-sso         # SSO end to end: real Pocket ID, murmur, gateway and browsers
make e2e-container   # the gateway in a container on a docker bridge, browsers via published ports
make e2e             # the older browser test (needs a gateway already running)
make test-join       # the join form regression
make test-settings   # settings persistence, the VAD gate, and the responsive tiers
make test-sso-ui     # the single sign-on UI in every mode, with /api/me mocked
```

### What `make integration` is for

Everything else in this repo covers one hop, and all of it can pass while the
system is broken. `make integration` stands up a real murmur on its own port, a
real gateway on the real route table, and real WebRTC peers, and asserts that
audio crossed the whole path — browser → WebRTC → gateway → OCB2 over UDP →
murmur → back — in both directions.

The trick that makes this possible without a codec dependency is in
`internal/voiceprobe`. The gateway never decodes Opus, so a recognisable byte
pattern injected at one edge arrives intact at the other, and every frame names
its sender. Assertions are therefore about *whose bytes arrived where*, not
about a counter going up. That distinction matters more than it sounds: an
audio decoder is a hiding failure mode. It conceals corruption behind a
plausible-sounding result, so a test that only checks "did something decode"
passes while the path is broken.

The peers are Pion rather than Chromium, which buys byte-exact attribution,
millisecond test times, and the race detector.
What it cannot cover is the browser's own media stack — the real Opus encoder,
echo cancellation, jitter buffer and packet loss concealment — which is why
`make e2e-real` exists.

Each test spawns its own murmur, on an ephemeral port with a temporary database.
That keeps runs independent of the development server in `server/` and of each
other, and it means an interrupted suite leaves nothing behind: the child gets
`Pdeathsig`, so the kernel reaps it even if the test binary is killed.

### The interop tests, and why they need an independent client

Every test above puts this gateway at *both* ends of the path, which is the one
thing a test suite built this way cannot see. A symmetric mistake — a wrong voice
target, a frame counter that does not advance, an Opus packet the other end cannot
decode, a user the server has quietly suppressed — keeps every counter green and
makes a deployment silent. "Nobody can hear me" is what that class of bug looks
like from outside, and no amount of self-consistency finds it.

So `gateway/test/integration/native_*_test.go` adds a Mumble client that shares no
code with `internal/mumble`: its own varint and protobuf handling, its own OCB2
voice channel, and the two rules `AudioOutputSpeech` applies before a native client
plays anything. It is a stand-in for the desktop client other people actually use.

Those tests decode with **libopus itself**, loaded at run time with `dlopen` rather
than linked, because the question being asked is "would a real decoder play this"
rather than "did the bytes arrive". Without it they skip, loudly:

```sh
MN_OPUS_LIB=/path/to/libopus.so.0 go test ./test/integration/ -run Native -v
```

`libopus0` and `libopus-dev` from the distribution are enough; no Opus is compiled
into the gateway, and the test skips rather than failing the build when it cannot
find a library.

### What `make e2e-real` is for

Byte-exact audio proves the *path*; it does not prove the sound comes out of the
speakers. That needs the browser's own decoder and audio pipeline, so this drives
two real Chromium instances with real audio.

Each browser is fed a *different* generated fixture — a distinct tone pair, gated
at a different rate — and the receiving side is analysed with WebAudio. The
assertion is therefore "B heard A, identified by frequency content", which
Chromium's built-in fake device cannot support because every instance emits the
same tone. The tap is installed by wrapping `RTCPeerConnection` from an init
script, so it reads the stream the browser's WebRTC stack produced rather than a
copy the app handed over, and the harness needs nothing from `web/src`.

It also checks the negative cases the packet counters cannot judge: that muting
produces real silence, and that unmuting brings the voice back.

`make e2e-real` starts its own murmur and gateway on free ports and tears them
down afterwards, so it is a test rather than a thing you have to set up first.

### What `make e2e-container` is for

It proves the container deployment below: the gateway image on a docker bridge
network, reachable only through its published ports, with two real browsers in
a container on a *second* bridge network. Docker isolates bridge networks from
each other, so those browsers are in the position of a browser across the LAN:
they can reach `<host address>:<published port>` and nothing else. A browser on
the host would not do, because on Linux the host routes straight to the
container's private address and the broken setup works from there.

`web/integration/container-e2e.sh` runs four scenarios and checks each verdict
against both the browsers and the gateway's own "webrtc connected" log:

| Scenario | Setup | Expected |
|---|---|---|
| `red-range` | ICE range published 1:1, no `-ice-public-ip` | no audio, ICE never connects |
| `green-range` | the same plus `-ice-public-ip <host address>` | audio both ways |
| `green-mux` | one published UDP port (`-ice-udp-port`) plus `-ice-public-ip` | audio both ways |
| `host-range` | `red-range`'s gateway, browsers on the host | audio (the bug hides locally) |

It needs docker and mumble-server, skips without them, runs the binary built
from the checkout inside the image (`make image` first if there is none), and
removes its `mn-ice-*` containers and networks on exit. Pick scenarios with
`web/integration/container-e2e.sh --scenarios "red-range green-mux"`.

### What `make e2e-default` is for

`make e2e-real` proves audio crosses the path. It cannot answer whether a person
who has just deployed this, opened it for the first time and started talking is
heard, because that question is settled long before the first packet moves: by the
defaults the app ships, by a microphone at a level a laptop actually produces, and
by whether a keypress the user pressed for unrelated reasons silences them.

So it is the same two-browser proof with the defaults left alone — empty storage, no
settings page, no key held — and a fixture twenty times quieter than the other two,
so the browser's gain control has to lift it the way it lifts a real voice. It is
the suite that would have caught a default that hands every new user a silent
microphone, and the gate that can only ever open once.

### What `make e2e-speaker` is for

Everything above measures audio from *inside* the browser, by tapping the
`RTCRtpReceiver` tracks. That cannot see the speaker: a media element that
rendered one of four voice slots, or nothing at all, would pass all of it.

So this one runs Chromium against a real audio output -- a PulseAudio null sink in
a container, with the sink's monitor recorded to a WAV -- and asks which of the
known fixture tones are actually in the recording. It runs without
`--autoplay-policy=no-user-gesture-required`, which the other browser tests pass
and which would hide an autoplay failure, and it mutes the browsers that are only
there to talk, since a talker renders the others' voices out of its own speakers.

It needs Docker, and skips cleanly without it. Every default scenario passes:

| Scenario | What it shows |
| --- | --- |
| `element-tone` | the harness hears a single media element |
| `talker-output-is-silent` | a talker browser cannot contaminate the recording |
| `multitrack-separate-elements`, `webrtc-separate-elements` | controls for the two below |
| `app-one-talker`, `app-late-talker` | one speaker is audible, including one who starts later |
| `app-two-talkers`, `app-four-talkers` | every simultaneous speaker is audible, up to all four slots |
| `app-no-gesture` | the app plays without any user gesture |
| `app-element-pause` | the app's media elements are the only thing writing to the output |
| `app-output-device` | choosing an output device keeps playing |

Two further scenarios characterise Chromium and fail by design, so they run only
by name (`make e2e-speaker-one SCENARIO=...`): `multitrack-one-element` (one
element given a multi-track stream of *oscillator* tracks renders only the first)
and `webrtc-one-mixed-stream` (remote WebRTC tracks mixed through an AudioContext
render silence). They are why the app does not mix through Web Audio. Remote
WebRTC tracks sharing one element are all rendered, which `app-four-talkers`
proves.

A caution recorded because it cost a wrong conclusion: an earlier version of this
harness gave every talker alice's fixture, so the second speaker was "inaudible"
at its own frequency and the app looked like it dropped every slot after the
first. Each talker now captures its own fixture.

### What `make test-pocketid` is for

SSO is tested against [Pocket ID](https://github.com/pocket-id/pocket-id), the
provider this project targets, booted from its published image
(`ghcr.io/pocket-id/pocket-id:v2.16.0`, pinned in
`web/integration/pocketid/pocketid.mjs`). `make test-pocketid` proves that harness
on its own, with no gateway: a throwaway node relying party runs the
authorization-code flow with PKCE in a real browser, verifies the ID token
against the provider's JWKS, and asserts that alice's token carries
`preferred_username=alice` and `groups` containing `mods`, and bob's does not.
If the gateway's SSO test fails while this passes, the gateway is the suspect.

Pocket ID is passkey-only, and nothing here clicks through its admin UI:

- `STATIC_API_KEY` gives an admin API key from the first request, so there is no
  initial-admin setup at all. Users, the `mods` group and the OIDC client
  (confidential, PKCE enforced, consent skipped) are made through the REST API.
- Each user gets a real passkey: a one-time access token signs them in inside a
  throwaway browser, the WebAuthn registration runs there against a CDP virtual
  authenticator, and the credential (private key included) is read back out.
- `signIn(page, 'alice')` installs that credential into a virtual authenticator
  on the page under test and presses Pocket ID's own "Sign in" button.
  `{ method: 'code' }` signs in with a one-time login code instead.

```js
import { startPocketId } from './integration/pocketid/pocketid.mjs'
const idp = await startPocketId({ redirectUris: ['http://127.0.0.1:8080/auth/callback'] })
// idp.issuer, idp.clientId, idp.clientSecret, idp.users.alice / .bob
await page.goto(gatewayUrl + '/auth/login')   // redirects to Pocket ID
await idp.signIn(page, 'alice')               // returns once redirected back
await idp.stop()
```

A test in another language can run `node web/integration/pocketid/cli.mjs
--redirect-uri URL`, which prints one line of JSON (issuer, client id and secret,
the admin API key, and a one-time login URL per user) and removes the container
when its stdin closes.

The issuer is `http://localhost:<port>`, not `127.0.0.1`: WebAuthn will not use
an IP address as a relying party, and Pocket ID takes its relying party and its
only accepted origin from `APP_URL`. The port is published on 127.0.0.1 only.

One trap worth knowing about for any browser test on a machine running docker:
Chromium aborts every request in flight with `ERR_NETWORK_CHANGED` whenever a
network interface appears or disappears — which is what any container starting
or stopping anywhere on the host does. Pocket ID's client-rendered pages then fail
to load a code-split chunk and show "Something went wrong". `signIn` reloads and
retries through that, and `gotoRetrying(page, url)` is exported for the same
purpose; the self-test passes with a docker network being created and removed
every 300ms throughout.

Cost: the image pull is ~10s, once. After that a run is ~10s, of which Pocket ID
startup is ~1s and population (users, client, two passkeys) well under one.
Containers are named `mn-pocketid-*` and labelled `mumble-neo.pocketid`; they are
removed on exit, on a signal, and by the shell trap if node is killed outright.
Without docker the test prints `SKIP` and exits 2.

### What `make e2e-sso` is for

`make integration` proves the gateway's SSO against an in-process fake provider;
`make test-pocketid` proves the Pocket ID harness against a throwaway relying
party. Neither has the shipped gateway talk to the provider people deploy.
`make e2e-sso` does: a real Pocket ID (the harness above), a murmur with a server
password and a channel only `#mods` may enter, the gateway binary configured
through its flags and `MUMBLE_NEO_*` (the client secret through the environment),
and real Chromiums signing in with passkeys. Murmur is asked what it saw through
SuperUser, by `gateway/test/murmuradmin`.

It checks, in required mode: the sign-in screen, "Sign in with Pocket ID", the
locked name and no password field although the server has one, Join; that two
signed-in users hear each other (by frequency, as `make e2e-real`); that alice
(group `mods`) can enter the `#mods` channel from the rail and bob is refused with
a visible message; that alice, registered on murmur, signs out (back to the
sign-in screen, `/api/me` unauthenticated) and signs in again in a new browser
context as the same registered user with the same certificate; and that a second
browser for alice makes the first say "signed in from another tab or device". Then
it restarts the gateway with `-sso-mode optional` on the same data directory:
alice is still the same registered user, a guest must type the server password (a
wrong one is a visible error, and the form lets them correct it), and a guest
cannot take the name `alice` while she is connected.

It needs docker and mumble-server, and skips (exit 2) without them. It builds the
gateway first. A run is about a minute; on failure it prints the gateway's,
murmur's and Pocket ID's logs.

### What the old `make e2e` covers

The earlier browser test remains useful for what it asserts about the roster and
the join flow. Its audio assertion counts RTP arriving from the microphone,
which is the inbound direction only; the return path was collected and never
asserted, so a gateway that sent no audio at all would have passed. That gap is
what `make integration` and `make e2e-real` close.

It runs at a fixed 1280px viewport. Below 1100px the member list becomes an
off-canvas drawer, and the roster assertion reads its text without opening
anything, so widening is the honest fix — teaching the test to open a drawer
would have it checking that a toggle works rather than that the roster renders.

`make test-settings` covers the parts the roster test cannot see: that
preferences survive a reload, that the gateway-owned rows show live session
values rather than placeholders, that the input level is genuinely sampled, and
that neither surface develops a horizontal scrollbar at any of ten widths.

`make test-sso-ui` needs no identity provider: it answers `/api/me` and
`/api/servers` in the browser with `page.route` and walks every SSO mode — off
(including an old gateway's 404, which must be today's form), required and
signed out (the sign-in screen and the login URL it navigates to), signed in
(locked name, no password field, sign-out POST, the Settings Account section),
and optional as a guest (Join blocked until a required server password is typed,
then sent as `hello.serverPassword`). The voice socket is the real gateway's, so
the joined cases need its configured server reachable, like `test-settings`.
Pass `--shots <dir>` through `node sso-ui-test.mjs` to keep screenshots.

## Deploying it

Setup guides live in [docs/](docs/README.md):

- [Deploying mumble-neo](docs/deployment.md): an all-in-one Docker Compose
  setup (HTTPS, Pocket ID, murmur and the gateway), the container on its own,
  or the binary; the voice port and public IP, reverse proxies, the LAN.
- [Single sign-on with Pocket ID](docs/sso-pocket-id.md): sign-in modes, the
  locked name, per-user Mumble certificates, Pocket ID groups as Mumble ACL
  tokens.
- [Configuration reference](docs/configuration.md): every flag and its
  `MUMBLE_NEO_*` environment variable.
- [CI and the container image](docs/ci.md): publishing
  `quay.io/dednets/mumble-neo` from Forgejo.

The short version:

```sh
docker run -d -p 127.0.0.1:8080:8080 -p 20000:20000/udp \
  -e MUMBLE_NEO_MUMBLE=mumble.example.com:64738 \
  -e MUMBLE_NEO_ICE_PUBLIC_IP=<the host's IP> \
  -v mumble-neo:/data quay.io/dednets/mumble-neo
```

with HTTPS in front (browsers allow the microphone only on a secure origin),
and murmur 1.5 or later.

Binding to `127.0.0.1` is the binary's default on purpose: without
[single sign-on](docs/sso-pocket-id.md) the gateway has no authentication of
its own, so it should not be exposed without it.

## Phase 7, and why it is not started

The WebTransport transport is designed for networks that block WebRTC rather than
for NAT as such. QUIC cannot reach a client behind NAT any better than WebRTC can;
both need a relay, and WebRTC's (TURN) is standardised and widely deployed while
QUIC has no equivalent. What QUIC does buy is that it is indistinguishable from
HTTPS to a middlebox, on a single UDP/443 port.

That is a real advantage in specific places and no advantage at all on a LAN or
the public internet, so it was always the last thing to build.

Building it is not a server-side change. WebTransport gives the browser streams
and datagrams, not a microphone, so the client would need its own media stack:
`MediaStreamTrackProcessor` to pull PCM off the microphone, `AudioEncoder` to
encode Opus, `AudioDecoder` to decode what comes back, and an `AudioWorklet` to
put it on the speakers -- replacing the echo cancellation, jitter buffer, packet
loss concealment and congestion feedback the browser's WebRTC pipeline gives us
for free. It also needs an HTTP/3 server with a certificate the browser trusts,
which the WebRTC path does not.

The `Transport` interface exists so this is additive, so the work has not been
lost, only deferred. Nothing in the Mumble client, the hub, the UI or the
end-to-end test needs to change to add it.

## Reference material

- [`mumble-voip/mumble`](https://github.com/mumble-voip/mumble) — protocol
  definition. `src/Mumble.proto` (BSD-3-Clause) is vendored in
  `gateway/internal/mumble/`. `src/crypto/CryptStateOCB2.cpp` is the algorithm
  reference for our port.
- [`mumble-voip/grumble`](https://github.com/mumble-voip/grumble) (BSD-3-Clause) —
  origin of the OCB2 implementation in `cryptstate/`.
- [`layeh/gumble`](https://github.com/layeh.com/gumble) (MPL-2.0) — origin of the
  varint codec in `varint/`.
- [`Johni0702/mumble-web-proxy`](https://github.com/Johni0702/mumble-web-proxy) —
  the Opus-into-RTP passthrough idea, from the 1.2/1.3 era.

## License

BSD-3-Clause. See [LICENSE](LICENSE) and per-file attribution in
`gateway/internal/mumble/`.