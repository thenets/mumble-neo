# Deploying mumble-neo

mumble-neo is one program, the **gateway**: it serves the web app, and it
speaks the Mumble protocol to a Mumble server (murmur) on each browser's behalf.
A deployment is therefore three things:

```
browser ──HTTPS + websocket──► reverse proxy ──► gateway ──TLS/TCP + UDP──► murmur
browser ◄──────── voice: WebRTC over one UDP port (20000) ────────►┘
```

- **murmur 1.5 or later.** The gateway speaks murmur 1.5's voice format only;
  a 1.3 or 1.4 server connects but carries no audio.
- **HTTPS in front of the gateway.** Browsers allow the microphone only on a
  secure origin: `https://…`, or `http://localhost`. A reverse proxy (Caddy,
  nginx, Traefik) is the usual way.
- **One UDP port reachable from browsers** for voice. Voice does not go through
  the proxy.

Optional: single sign-on through Pocket ID (or any OIDC provider), covered in
[sso-pocket-id.md](sso-pocket-id.md).

Three ways to run it follow, most complete first.

## 1. Everything on one host, with single sign-on

[`examples/compose.yaml`](examples/compose.yaml) runs Caddy (TLS), Pocket ID,
murmur and the gateway together. It has been booted end to end: OIDC discovery
through the proxy, the sign-in redirect, and murmur's passwords.

You need a host with a public IP, Docker with the compose plugin, and two DNS
names pointing at it: one for voice (`voice.example.com` below) and one for the
identity provider (`id.example.com`).

1. Copy the three files from [`examples/`](examples/) (`compose.yaml`,
   `Caddyfile`, `.env.example`) into a directory on the host.
2. Replace `example.com` with your domain in `compose.yaml` and `Caddyfile`.
   Keep the `aliases` entry under `caddy` matching the identity name: it lets
   the gateway reach Pocket ID through Caddy from inside the compose network.
3. `cp .env.example .env` and fill in `PUBLIC_IP`, `POCKET_ID_ENCRYPTION_KEY`
   and `MURMUR_SUPERUSER_PASSWORD` (and `MURMUR_SERVER_PASSWORD` if you want one).
4. Open the firewall: `80/tcp` and `443/tcp` for Caddy, `20000/udp` for voice,
   and `64738/tcp+udp` only if desktop Mumble clients should connect too.
5. Start the identity provider first, because the gateway needs an OIDC client
   that does not exist yet:

   ```sh
   docker compose up -d caddy pocket-id
   ```

6. Follow [sso-pocket-id.md](sso-pocket-id.md#1-set-up-pocket-id) to create
   the Pocket ID admin and the OIDC client, and put the client ID and secret in
   `.env`.
7. Start the rest:

   ```sh
   docker compose up -d
   docker compose ps   # mumble-neo should become "healthy"
   ```

8. Open `https://voice.example.com`, sign in, and join.

Back up the `mumble-neo-data` volume: it holds every user's Mumble certificate,
and losing it orphans their registrations on murmur (see
[the data directory](#the-data-directory)). Back up `pocket-id-data` and
`murmur-data` too; those are the user accounts and the server's channels and
registrations.

## 2. The container on its own

When murmur and TLS already exist elsewhere:

```sh
docker run -d --name mumble-neo --restart unless-stopped \
  -p 127.0.0.1:8080:8080/tcp \
  -p 20000:20000/udp \
  -e MUMBLE_NEO_MUMBLE=mumble.example.com:64738 \
  -e MUMBLE_NEO_ICE_PUBLIC_IP=203.0.113.10 \
  -v mumble-neo:/data \
  quay.io/dednets/mumble-neo
```

Port 8080 is published on loopback only, for a reverse proxy on the same host
to reach (see [HTTPS](#https-and-the-reverse-proxy)). Add SSO with the
`MUMBLE_NEO_OIDC_*` variables from [sso-pocket-id.md](sso-pocket-id.md).

Image tags:

| Tag | What it is |
|---|---|
| `latest` | the newest commit on `main` |
| `1.2.3` | the release tagged `v1.2.3` |
| `abc1234` | any commit CI built, by short SHA |

Pin a release or a SHA in production; `latest` moves on every merge.

The image is distroless (about 20 MB), runs as uid 65532, keeps state in the
`/data` volume, and has a `HEALTHCHECK` (`mumble-neo-gateway -healthcheck`).
Every setting is an environment variable; see
[configuration.md](configuration.md).

## 3. The binary

```sh
make gateway        # builds web/ and embeds it: gateway/bin/mumble-neo-gateway
./gateway/bin/mumble-neo-gateway -mumble mumble.example.com:64738
```

It listens on `127.0.0.1:8080` by default, which is a secure origin on that
machine only. To serve other devices, see [the LAN](#on-a-lan-without-a-proxy)
or put a proxy in front.

## Voice: the UDP port and the public IP

The gateway tells each browser where to send voice: its ICE *candidates*. By
default these are the addresses the gateway can see on its own interfaces.
Inside a Docker bridge network that is the container's private address
(`172.17.x.x`), which a browser elsewhere cannot reach, even with the port
published. Then everything looks fine (the page loads, the roster fills, chat
works) and nobody hears anybody.

So in a container, tell the gateway the address browsers reach it on:

- `MUMBLE_NEO_ICE_PUBLIC_IP`: the host's public IP on a server, or its LAN IP
  (say `192.168.1.20`) for a LAN-only deployment. It must be an IP, not a
  hostname; one IPv4 and one IPv6 address may be given, comma separated. The
  private address is then not advertised at all.
- `MUMBLE_NEO_ICE_UDP_PORT` (image default `20000`): one UDP port carries every
  browser's media; browsers are told apart by their ICE credentials. Publish it
  with the **same number on both sides** (`-p 20000:20000/udp`), because the
  advertised candidate carries the container's port.

A port range is still available (`MUMBLE_NEO_ICE_UDP_PORT=` empty, plus
`MUMBLE_NEO_ICE_PORT_MIN` / `_MAX`, published 1:1), at one or more ports per
browser. Host networking (`--network host`) also works, with no public IP
needed on a LAN.

Browsers behind ordinary NAT, symmetric NAT included, connect to a gateway with
a fixed public address directly. What this does not cover is a browser that
cannot use UDP at all; see the next section.

`make e2e-container` proves this setup with real browsers on a separate Docker
network.

### Browsers that refuse direct UDP

Brave's "WebRTC IP handling policy: disable non-proxied UDP", uBlock's WebRTC
leak protection and some corporate networks leave the browser with **no ICE
candidate at all**: it cannot send audio and cannot receive it, however
reachable the gateway is. The only way through is a TURN relay reached over TCP.

Point `-turn-url` at a coturn running `--use-auth-secret` and give the gateway
the same secret in `MUMBLE_NEO_TURN_SECRET` (the environment rather than
`-turn-secret`, so it is not in the process list). Each browser gets its own
time-limited credential in the welcome message; the secret never leaves the
gateway.

```sh
MUMBLE_NEO_TURN_SECRET=... mumble-neo-gateway \
  -turn-url "turn:relay.example.org:3478?transport=tcp,turn:relay.example.org:3478"
```

Without a relay, such a browser is told so on joining ("this browser offered no
network path for audio") instead of failing ICE thirty seconds later.
`node web/e2e.mjs --no-direct-udp` runs both browsers under that policy.

## HTTPS and the reverse proxy

Terminate TLS at a proxy and run the gateway on plain HTTP behind it. The proxy
carries the web app and the websocket; voice goes straight to the UDP port.

**Do not set `-allow-any-origin`.** The gateway's websocket origin check
compares the browser's `Origin` with the request's `Host`, ignoring the scheme
because TLS ends at the proxy. It passes as long as the proxy forwards the
original `Host`. Caddy and Traefik do by default. With SSO on, the gateway
refuses to start with `-allow-any-origin` at all
([why](sso-pocket-id.md#origins-and--allow-any-origin)).

Caddy:

```
voice.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

nginx, which needs `Host` and the websocket upgrade set explicitly:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1h;   # the control websocket is long-lived
}
```

A `403` on `/ws` behind a proxy means the `Host` header was rewritten.

## On a LAN without a proxy

Plain HTTP on a LAN address does not work: browsers treat only `localhost` as
secure, so `http://192.168.x.x` gets no microphone, silently. Let the gateway
serve HTTPS itself with a self-signed certificate:

```sh
./gateway/bin/mumble-neo-gateway -listen 0.0.0.0:8080 -tls-dir ./tls
```

`-tls-dir` creates a certificate covering `localhost` and every local address,
and reuses it later. Each device shows one certificate warning; accept it and
the origin is secure. Open `https://<LAN address>:8080` (the gateway logs the
URL).

`-allow-any-origin` is **not** needed here: the page and the websocket come
from the same address, so the origin check passes. (Older versions of the README
said otherwise.) Without SSO, anyone who can reach a LAN-exposed gateway can
use it; treat that as a trusted network only.

## Locking it down

For anything reachable from the internet:

- **Turn on SSO**, `required` mode: [sso-pocket-id.md](sso-pocket-id.md).
  Without it the gateway has no authentication of its own.
- **Fix the server list.** By default a browser may ask the gateway to connect
  to *any* Mumble address, which turns the gateway into a proxy that reaches
  anything it can see. Set `MUMBLE_NEO_ALLOW_ANY_SERVER=false`, and list the
  servers with `MUMBLE_NEO_MUMBLE` or `MUMBLE_NEO_SERVERS`
  (`name=host:port,…`).
- **Keep secrets in the environment**, not on the command line.

## The data directory

`-data-dir` (`/data` in the image) matters once SSO is on. It holds:

- `session.key`, which encrypts and signs the sign-in cookies. It must be
  readable only by the gateway's user. Deleting it signs everyone out.
- `certs/`, one Mumble client certificate per signed-in user. murmur identifies
  registered users by certificate, so **losing this directory orphans every
  registration made through the gateway**. Persist it and back it up.

## Upgrading

Pull the new image and recreate the container (`docker compose pull && docker
compose up -d`). Sessions and certificates live in `/data`, so they survive;
connected users reconnect. Read the commit log for flag changes; an invalid
setting stops the gateway with a message rather than running misconfigured.

## Checking it works

- `curl https://voice.example.com/healthz` returns `{"status":"ok",…}`.
- `curl https://voice.example.com/api/me` shows the SSO mode.
- In the browser, join and watch the user tile: it shows the connection state
  and voice statistics. If roster and chat work but nobody hears anything, it
  is almost always the [UDP port or the public IP](#voice-the-udp-port-and-the-public-ip).
- The gateway logs which path voice to murmur took. If UDP to murmur is
  blocked, it says `carrying voice over the control channel` and keeps working
  over TCP.
