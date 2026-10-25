# mumble-client-e2e: the real Mumble desktop client, headless

`make e2e-mumble` runs the official Mumble client (the distro's `mumble`,
1.5.735 on Debian 13) against a server under test and proves the acceptance
goal for classic clients: **a regular client connects, stays connected, uses
UDP both ways, talks and listens; with UDP blocked it falls back to the TCP
tunnel and still talks and listens.**

```sh
make e2e-mumble                                   # mumble-neo (server/bin/mumble-neo, run `make server` first)
MUMBLE_E2E_SERVER=murmur make e2e-mumble          # the real murmur (mumble-server), to prove the harness
MUMBLE_E2E_SOAK=10m make e2e-mumble               # the full acceptance soak
MUMBLE_E2E_SCENARIOS=udp-blocked make e2e-mumble  # one scenario
```

Exit status: 0 passed, 1 failed, 2 nothing to test (a tool is missing, or the
mumble-neo binary has no classic gateway: nothing listens on
`-mumble-classic-listen`).

## What runs

| Piece | Where |
| --- | --- |
| Orchestration: tools check, server, Xvfb, per-client PulseAudio and Mumble home, cleanup | `scripts/mumble-client-e2e/run.sh` |
| Scenario driver and judge: peer, tones, nftables, sampling, verdict | `server/test/mumble-e2e/` (Go, `package main`) |
| Classic Mumble peer | `server/internal/mumble/classictest` |
| Opus encode and decode for the tones | `server/internal/opusprobe` (libopus via dlopen, cgo) |

Each scenario gets a fresh server and a fresh client:

- **Server under test.** mumble-neo: `server/bin/mumble-neo -listen
  127.0.0.1:<p1> -data-dir <tmp> -mumble-classic-listen 127.0.0.1:<p2>`.
  murmur: a private `mumble-server -fg -ini <tmp>/murmur.ini` on
  127.0.0.1:<p2>. Ports are free random ones, never 4096.
- **Display.** One Xvfb for the run, on the first free display from :140.
- **Audio.** A PulseAudio daemon per client, its socket in the client's own
  `XDG_RUNTIME_DIR` (`$work/<scenario>/client/run/pulse.sock`, kept short:
  a unix socket path is limited to 108 bytes), no session D-Bus (unset, or it
  collides with the user's PulseAudio name), with two null sinks: `mic`
  (Mumble's input is `mic.monitor`; the driver's `tone 440` subcommand is
  piped into it with `pacat --latency-msec=20`) and `out` (Mumble's output;
  `parec -d out.monitor` records it).
- **Mumble client.** Its own `HOME`, `XDG_*` directories, settings file,
  database and certificate, launched as
  `mumble -m -c <home>/mumble_settings.json --default-certificate-dir <certs> "mumble://mumble-e2e@127.0.0.1:<p2>/?version=1.5.0"`.
- **Peer.** A `classictest` client, `e2e-peer`, in the same (root) channel,
  **over the TCP tunnel only**: every UDP packet on the server's port is then
  the Mumble client's, which makes the UDP counters exact.
- **UDP counters and blocks.** An nftables table (`inet mne2e_<pid>`, via
  `sudo -n nft`) on the output hook: named counters for UDP to and from the
  server's port, and, when blocking, a chain at priority -10 that drops (and
  counts) both directions. Loopback packets pass the output hook once each
  way, so one chain sees everything.

## Timeline and checks

t=0 is when the server announces the client's user to the peer. The peer then
sends a 660 Hz tone (Opus, 20 ms packets) for the whole run; the client sends
the 440 Hz tone from its microphone (continuous transmission). Every second
the driver samples the client's presence and session, the client process, the
UDP counters and `/healthz` (mumble-neo); every 5 s it asks the server for the
client's `UserStats`.

| Scenario | Phases | Expected |
| --- | --- | --- |
| `udp` | `udp` 0..soak | UDP both ways at voice rate |
| `udp-blocked` | `tunnel` 0..soak (UDP dropped before the client starts) | the client falls back to the TCP tunnel; voice both ways over TCP |
| `udp-lost` | `udp` 0..30 s, `udp-outage` 40 s (UDP dropped mid-call), `udp-restored` 60 s | stays connected through the outage, keeps probing UDP, voice back over UDP after it |

Checks per phase, judged from `start + settle` (5 s for a fresh UDP phase,
`MUMBLE_E2E_FALLBACK`=30 s after a block, 10 s after an unblock):

- **stays connected**: present at every one-second sample of the whole phase,
  always the first session id (a reconnect fails it), process alive.
- **tone client -> peer**: the peer decodes the client's voice; 440 Hz is the
  FFT peak (within 10 Hz, at least half the energy, above -50 dBFS) in at
  least 90% of the seconds.
- **tone peer -> client**: the same on the recording of the client's speakers,
  660 Hz.
- **UDP both ways** (`udp` phases): at least 30 packets/s each way in every
  10 s window (voice is 50/s; measured 50.2/s).
- **UDP blocked, voice over the TCP tunnel** (`tunnel`): no UDP delivered, the
  client's UDP dropped (it keeps probing), and the tones above still pass.
- **UDP outage, client keeps trying UDP** (`udp-outage`): no UDP delivered,
  client UDP dropped; the tone checks are reported as SKIP (silence is the
  expected behaviour, see below).
- **server UserStats**, when the server answers them: `from_client.good` (the
  server's count of UDP packets it decrypted from the client) grows at voice
  rate on UDP, stays flat when blocked; in `tunnel`, the client's own
  `tcp_packets` grows. SKIP when the server does not answer.
- **healthz sessions** (mumble-neo only): `/healthz` reports at least 2
  sessions (peer and client) throughout.

Output: the driver prints a PASS/FAIL/SKIP line per check and the script a
summary per scenario. On a failure the work directory is kept and the tails of
the Mumble, server and PulseAudio logs are printed; `report.json` there has
every sample, every `UserStats`, the per-second tone analysis both ways and
the per-second packet counts. `MUMBLE_E2E_KEEP=1` keeps it on success too.

## Knobs

| Variable | Default | |
| --- | --- | --- |
| `MUMBLE_E2E_SERVER` | `neo` | `neo` or `murmur` |
| `MUMBLE_E2E_SCENARIOS` | `udp,udp-blocked,udp-lost` | comma list |
| `MUMBLE_E2E_SOAK` | `2m` | main phase of `udp` and `udp-blocked` (`10m` for acceptance) |
| `MUMBLE_E2E_FALLBACK` | `30s` | settle time after UDP is blocked |
| `MUMBLE_E2E_KEEP` | `0` | `1` keeps the work directory |
| `MUMBLE_NEO_BIN` | `server/bin/mumble-neo` | |
| `MUMBLE_SERVER_BIN` | `mumble-server` or `murmurd` | |
| `MUMBLE_CLIENT_BIN` | `mumble` | |

The driver has more flags (`server/test/mumble-e2e -h`): tones, thresholds,
outage and restore lengths.

Requirements: `sudo apt-get install -y mumble xvfb pulseaudio
pulseaudio-utils sqlite3 nftables` (and `mumble-server` for murmur mode),
passwordless `sudo` for `nft`, Go with cgo (libopus is loaded at run time).

## Mumble 1.5 client quirks (learnt the hard way)

- **Settings** are JSON (`mumble_settings.json`), grouped by category, keys
  from `src/mumble/SettingsKeys.h`, enums as strings
  (`EnumStringConversions.cpp`): `audio.transmit_mode` = `"Continuous"`,
  `audio.noise_cancel_mode` = `"Off"`, `audio.echo_cancel_mode` =
  `"Disabled"`, `audio.input_system`/`output_system` = `"PulseAudio"`,
  `audio_backend.pulseaudio_input`/`pulseaudio_output` = source/sink names,
  `misc.audio_wizard_has_been_shown` = `true` (else the audio wizard runs
  modally at start), `misc.database_location`, `ui.quit_behavior` =
  `"AlwaysQuit"`. Only values that differ from the defaults need to be
  present; `settings_version: 1` is required. `-c <file>` picks the file (it
  must end in `.json`).
- **Audio backend**: without `input_system`/`output_system` the client may
  pick PipeWire (its library is installed, its daemon is not) and abort with
  "pure virtual method called". Noise suppression (Speex, the default) and
  echo cancellation would eat a steady test tone: both off.
- **Microphone**: PulseAudio's `module-sine-source` hands readers ~2 s blocks,
  so Mumble sends 100 packets every 2 s in bursts. A null sink fed by `pacat
  --latency-msec=20` gives a steady 50 packets/s, like a real microphone.
- **Client certificate**: with none in the settings, Mumble imports
  `MumbleAutomaticCertificateBackup.p12` (no password) from the "default
  certificate directory" (`--default-certificate-dir`, else the Documents
  folder) and only runs the certificate wizard if that fails. The harness
  makes an RSA 2048 self-signed one with openssl.
- **Server certificate trust**: Mumble accepts a certificate that fails
  verification without asking when the database table `cert`
  (`hostname`, `port`, `digest`) has the SHA-1 of the server's leaf
  certificate DER, lower-case hex, for exactly the host string and port of the
  URL. The harness creates the database with that table (Mumble adds its
  other tables with `CREATE TABLE IF NOT EXISTS`) and the digest read with
  `openssl s_client | openssl x509 -fingerprint -sha1`.
- **URL**: `mumble://[user[:password]@]host[:port][/channel[/sub...]][?version=x.y.z]`;
  `version` picks the URL handling (defaults to 1.2.0); `1.5.0` here.
  `-m` allows several instances.
- **RPC**: `mumble rpc mute|unmute|deaf|undeaf|starttalking|stoptalking|...`
  talks to a running client over the local socket
  `$XDG_RUNTIME_DIR/MumbleSocket` (unused by the harness, but per-instance
  `XDG_RUNTIME_DIR` keeps it working with several clients).
- **UDP fallback** (`ServerHandler.cpp`): the client switches to the TCP
  tunnel only if, 20 s after connecting, the server's or its own UDP good
  counter is still 0, i.e. UDP never worked. It then shows a (non-modal)
  "UDP packets cannot be sent to or received from the server. Switching to
  TCP mode." box, and records the server (by certificate key) in the
  database table `udp`, so the next connection to it starts in TCP mode. If
  UDP worked and then stops, the client never falls back: voice is lost until
  UDP returns (then it resumes at once, no reconnect). The `udp-lost`
  scenario tests exactly that, and measured 20 s from connect to tunnelled
  voice in `udp-blocked`.

## What mumble-neo mode expects from the gateway

- Flags: `-mumble-classic-listen 127.0.0.1:<port>` (TCP TLS and UDP on the
  same port), on by default (`-mumble-classic`). Any TLS certificate: the
  harness pins whatever leaf it serves.
- `/healthz` on `-listen` counts each bridged classic connection as a session.
- Classic to classic voice: the peer is a classic client too, so voice has to
  cross the bridge both ways (UDP for the client; the tunnel for the peer,
  which never opens UDP).
- Voice to a classic client whose UDP is unknown or dead goes over the
  `UDPTunnel` (murmur's rule: once the client sends anything tunnelled, until
  it sends voice over UDP again).
- Optional but checked when present: answer `UserStats{session, stats_only}`
  about another user in the same channel with `from_client` (good, late,
  lost, resync of the UDP packets the gateway decrypted from that client),
  `udp_packets`/`tcp_packets` and `udp_ping_avg`/`tcp_ping_avg` as the client
  reported them in its Ping. Without it those checks are SKIP and the UDP
  proof rests on the nftables counters.
