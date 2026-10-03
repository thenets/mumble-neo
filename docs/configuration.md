# Configuration reference

Every setting of the gateway is a command-line flag, and every flag can also be
set from the environment.

## Flags and environment variables

The variable is the flag's name in upper case, dashes as underscores, prefixed
with `MUMBLE_NEO_`: `-allow-any-server=false` is
`MUMBLE_NEO_ALLOW_ANY_SERVER=false`.

- A flag given on the command line wins over the environment.
- An empty variable counts as unset.
- An invalid value stops the gateway with an error naming the variable.
- A `MUMBLE_NEO_*` variable that matches no flag is reported at startup, so a
  typo is not silently ignored.

Prefer the environment for secrets (`MUMBLE_NEO_OIDC_CLIENT_SECRET`,
`MUMBLE_NEO_PASSWORD`): any user on the machine can read a process's command
line. In the container, also prefer it for the listen address and TLS settings:
the health check runs as a second process that sees the image's environment but
not the server's arguments.

This table is generated from `mumble-neo-gateway -h`, which is always the final
word for the build you are running.

### Serving the web client

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `-listen` | `MUMBLE_NEO_LISTEN` | `127.0.0.1:8080` | address to serve the web client on |
| `-tls-cert` | `MUMBLE_NEO_TLS_CERT` |  | TLS certificate; enables HTTPS |
| `-tls-key` | `MUMBLE_NEO_TLS_KEY` |  | TLS private key |
| `-tls-dir` | `MUMBLE_NEO_TLS_DIR` |  | generate a self-signed certificate here for LAN testing |
| `-allow-any-origin` | `MUMBLE_NEO_ALLOW_ANY_ORIGIN` |  | accept websockets from any origin: only for a dev server on another origin; refused with SSO (see docs/deployment.md) |
| `-dev` | `MUMBLE_NEO_DEV` |  | serve the frontend from disk instead of the embedded build |
| `-web` | `MUMBLE_NEO_WEB` |  | directory to serve the frontend from (implies -dev) |

### Mumble servers

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `-mumble` | `MUMBLE_NEO_MUMBLE` | `127.0.0.1:64738` | Mumble server host:port |
| `-password` | `MUMBLE_NEO_PASSWORD` |  | password for the default Mumble server |
| `-servers` | `MUMBLE_NEO_SERVERS` |  | comma separated name=host:port list offered to browsers |
| `-allow-any-server` | `MUMBLE_NEO_ALLOW_ANY_SERVER` | `true` | let browsers connect to any Mumble address (an SSRF primitive; see README) |
| `-name` | `MUMBLE_NEO_NAME` | `guest` | display name used when the browser supplies none |

### Voice (WebRTC)

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `-ice-public-ip` | `MUMBLE_NEO_ICE_PUBLIC_IP` |  | comma separated IPs to advertise instead of local addresses (container/1:1 NAT: the host's address) |
| `-ice-udp-port` | `MUMBLE_NEO_ICE_UDP_PORT` |  | carry every browser's media on this one UDP port (overrides the range for host candidates) |
| `-ice-port-min` | `MUMBLE_NEO_ICE_PORT_MIN` |  | first UDP port for ICE (one or more per browser) |
| `-ice-port-max` | `MUMBLE_NEO_ICE_PORT_MAX` |  | last UDP port for ICE |
| `-ice` | `MUMBLE_NEO_ICE` |  | comma separated STUN/TURN URLs |
| `-turn-url` | `MUMBLE_NEO_TURN_URL` |  | comma separated TURN URLs handed to browsers with a per-session credential minted from -turn-secret |
| `-turn-secret` | `MUMBLE_NEO_TURN_SECRET` |  | coturn static-auth-secret for -turn-url (prefer MUMBLE_NEO_TURN_SECRET) |
| `-turn-ttl` | `MUMBLE_NEO_TURN_TTL` | `24h0m0s` | lifetime of each browser's TURN credential |
| `-slots` | `MUMBLE_NEO_SLOTS` | `4` | simultaneous speakers to render (one audio stream each) |
| `-transport` | `MUMBLE_NEO_TRANSPORT` | `webrtc` | browser transport: webrtc or webtransport |

### Single sign-on

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `-sso-mode` | `MUMBLE_NEO_SSO_MODE` | `off, or optional when -oidc-issuer is set` | single sign-on: off, optional or required |
| `-oidc-issuer` | `MUMBLE_NEO_OIDC_ISSUER` |  | OIDC issuer URL, e.g. https://id.example.com (Pocket ID's base URL) |
| `-oidc-client-id` | `MUMBLE_NEO_OIDC_CLIENT_ID` |  | OIDC client ID |
| `-oidc-client-secret` | `MUMBLE_NEO_OIDC_CLIENT_SECRET` |  | OIDC client secret; empty for a public client (prefer MUMBLE_NEO_OIDC_CLIENT_SECRET) |
| `-oidc-redirect-url` | `MUMBLE_NEO_OIDC_REDIRECT_URL` |  | this gateway's public callback URL, <public URL>/auth/callback |
| `-oidc-scopes` | `MUMBLE_NEO_OIDC_SCOPES` | `openid,profile,email,groups` | comma separated scopes to request |
| `-oidc-username-claim` | `MUMBLE_NEO_OIDC_USERNAME_CLAIM` | `preferred_username` | claim that becomes the (locked) Mumble username |
| `-oidc-groups-claim` | `MUMBLE_NEO_OIDC_GROUPS_CLAIM` | `groups` | claim holding the groups sent to Mumble as access tokens |
| `-oidc-provider-name` | `MUMBLE_NEO_OIDC_PROVIDER_NAME` | `SSO` | name on the sign-in button ("Sign in with <name>") |
| `-oidc-provider-logout` | `MUMBLE_NEO_OIDC_PROVIDER_LOGOUT` |  | signing out also ends the session at the provider (RP-initiated logout) |
| `-session-ttl` | `MUMBLE_NEO_SESSION_TTL` | `24h0m0s` | how long a sign-in lasts (at most 168h0m0s) |
| `-data-dir` | `MUMBLE_NEO_DATA_DIR` |  | directory for persistent state: the session key and per-user Mumble certificates (required with SSO; back it up) |

### Operations

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `-log-level` | `MUMBLE_NEO_LOG_LEVEL` | `info` | debug, info, warn or error |
| `-healthcheck` | `MUMBLE_NEO_HEALTHCHECK` |  | probe /healthz on the -listen address and exit 0 if healthy (for container health checks) |
| `-version` | `MUMBLE_NEO_VERSION` |  | print the version and exit |

## Values the container image changes

The image sets these; everything else keeps the binary's default. All can be
overridden with `-e`.

| Variable | Image default | Why |
|---|---|---|
| `MUMBLE_NEO_LISTEN` | `0.0.0.0:8080` | a container has to listen beyond loopback |
| `MUMBLE_NEO_ICE_UDP_PORT` | `20000` | every browser's media on one UDP port, so one `-p 20000:20000/udp` covers all of them |
| `MUMBLE_NEO_DATA_DIR` | `/data` | the session key and per-user certificates; used only when SSO is on |

Setting the data directory does not turn SSO on: `MUMBLE_NEO_OIDC_ISSUER` (or
`MUMBLE_NEO_SSO_MODE`) does.

## Rules checked at startup

The gateway refuses to start, with a message saying what to change, when:

- `-sso-mode` is `optional` or `required` but the issuer, client ID, redirect
  URL or data directory is missing;
- `-oidc-redirect-url` is not an absolute `http(s)` URL ending in
  `/auth/callback`;
- OIDC discovery against `-oidc-issuer` fails (the provider must be reachable
  when the gateway starts; the container's restart policy retries);
- SSO is on and `-allow-any-origin` is set (see
  [SSO: origins](sso-pocket-id.md#origins-and--allow-any-origin));
- `session.key` in the data directory can be read by group or others, or is a
  symlink;
- only one of `-ice-port-min` / `-ice-port-max` is set, or `-ice-public-ip`
  holds a hostname, an unspecified address (`0.0.0.0`, `::`), a duplicate, or
  more than one address per IP family.
