# Deploying mumble-neo

mumble-neo is one program. It serves the web client and the voice server on
**one port, over both TCP and UDP** (8443 by default):

| Port | Protocol | What uses it |
|---|---|---|
| 8443/tcp | HTTPS (HTTP/1.1, HTTP/2) | loading the web page, `/api/v1/info`, `/healthz`, and the WebSocket relay `/neo/v1/ws` |
| 8443/udp | HTTP/3 + WebTransport (QUIC) | the session itself: control messages, voice, avatars and attachments |
| 64738/tcp | TLS + Mumble protocol | classic Mumble clients' connection ([mumble-classic.md](mumble-classic.md)) |
| 64738/udp | Mumble UDP voice | classic Mumble clients' voice |

UDP is the fast path. A client whose network blocks UDP to the server falls
back to the WebSocket relay on the TCP port (the same session, carried over
TCP: it works, but loss on the path delays voice instead of dropping a
frame). Open both, with the same number.

Port 64738 serves stock Mumble clients (on by default; `-mumble-classic=false`
turns it off, `-mumble-classic-listen` moves it). Their audio is decrypted by
the server, so it is not end-to-end encrypted; see
[mumble-classic.md](mumble-classic.md). Open it for TCP and UDP too if you
want them.

There is no database server, no TURN server and no Mumble server to run next
to it: state is one SQLite file in the data directory.

## The binary

```sh
make server                         # builds the Rust server with the web client embedded
./core/target/release/mumble-neo -listen 0.0.0.0:8443 -data-dir /var/lib/mumble-neo
```

The build needs Rust, a C compiler and CMake for the bundled dependencies,
and Node for the web client. A Linux binary uses the system C runtime for
its architecture. The optional `ffmpeg` program with the
libvpx-vp9 encoder (Debian's and most distributions' `ffmpeg` package has
it): with it in `PATH`, `-video-transcode auto` turns on the transcoded
screen-share layer for viewers on slow links (docs/protocol.md section 9),
each transcoder an ffmpeg child process in its own process group, using up
to 2 threads (about 8% of one core for a 1280×720 30 fps source made into
640×360 at 10 fps). Without it the layer stays off and nothing else changes.
A minimal systemd unit:

```ini
[Unit]
Description=mumble-neo voice server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/mumble-neo -listen 0.0.0.0:8443 -data-dir /var/lib/mumble-neo
DynamicUser=yes
StateDirectory=mumble-neo
Restart=on-failure
# Lets an unprivileged process bind 443 if you choose it.
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
```

`SIGTERM` (and Ctrl-C) shuts down gracefully: every session is closed with
"server shutting down" and pending data is flushed. `SIGHUP` reloads
`-tls-cert`/`-tls-key`.

## The container

```sh
docker run -d --name mumble-neo --restart unless-stopped \
  -p 8443:8443/tcp -p 8443:8443/udp \
  -p 64738:64738/tcp -p 64738:64738/udp \
  -v mumble-neo:/data \
  dist.thenets.org/mumble-neo:latest
docker logs mumble-neo 2>&1 | grep admin_bootstrap_token   # first start only
```

The image (linux/amd64 and linux/arm64) is distroless, runs as uid 65532,
keeps its state in the `/data` volume, and sets
`MUMBLE_NEO_LISTEN=0.0.0.0:8443` and `MUMBLE_NEO_DATA_DIR=/data`. Configure it
through `MUMBLE_NEO_*` variables ([configuration.md](configuration.md)). Its
`HEALTHCHECK` runs `mumble-neo -healthcheck`, which reads the same
environment, so it follows a changed `MUMBLE_NEO_LISTEN`.

The image also carries `/usr/local/bin/ffmpeg`, a static build cut down to
what the screen-share transcoder runs (IVF over pipes, the VP9 decoder,
libvpx-vp9 and the select/scale filters, about 7 MB), so
`-video-transcode auto` turns the transcoded layer on in a container. It
is built from a pinned FFmpeg release tarball (checked by SHA-256) and
Debian's static libvpx in the Dockerfile's `ffmpeg` stage; bump
`FFMPEG_VERSION` and `FFMPEG_SHA256` together. Its licence (LGPL-2.1 or
later), a `SOURCE` note with the tarball, checksum and configure line, and
the copyright files of the libraries linked into it are in
`/usr/share/doc/ffmpeg/`; the project's `LICENSE` and the third-party
notices of the server and web client are in `/usr/share/doc/mumble-neo/`
([licensing.md](licensing.md)).

Pin a release or a commit tag in production; `latest` follows `main`.

### Compose

[examples/compose.yaml](examples/compose.yaml) is a complete deployment:

```yaml
services:
  mumble-neo:
    image: dist.thenets.org/mumble-neo:latest
    restart: unless-stopped
    environment:
      MUMBLE_NEO_SERVER_NAME: Example voice
      MUMBLE_NEO_ACME_DOMAINS: voice.example.com
      MUMBLE_NEO_ACME_EMAIL: admin@example.com
      MUMBLE_NEO_LISTEN: 0.0.0.0:443
      MUMBLE_NEO_ACME_HTTP_LISTEN: 0.0.0.0:80
    ports:
      - "443:443/tcp"
      - "443:443/udp"
      - "80:80/tcp"
      - "64738:64738/tcp"
      - "64738:64738/udp"
    volumes:
      - mumble-neo-data:/data
volumes:
  mumble-neo-data:
```

### Behind a reverse proxy

mumble-neo terminates TLS itself, on TCP **and** on UDP, with the same
certificate. A reverse proxy such as Caddy, nginx or Traefik can forward the
HTTPS side, and since the WebSocket relay lives there too (`/neo/v1/ws`), a
proxy now carries **everything** a client needs over TCP: the page,
`/api/v1/info` and the whole session through the relay. What it cannot carry
is the QUIC session: browsers open it over HTTP/3 straight to the address in
`/api/v1/info`, and proxying it would need a proxy that relays WebTransport
(Caddy, for one, does not). So:

- **UDP is the fast path when the client can reach it.** `/api/v1/info`
  advertises the QUIC address (the request's host, or `-public-url`); the
  client tries it first and falls back to the relay through the proxy when it
  does not answer. Publish the UDP port where clients can reach it (or not, if
  everyone is fine on the relay).
- **Set `-trusted-proxies`** to the proxy's address, or bans and rate limits
  see every relay client as the proxy: with it, the server reads the client
  address from `X-Forwarded-For` (Caddy and nginx set it), and only from
  proxies on that list.
- **The server must learn the host the browser dialled**, and the proxy must
  allow WebSocket upgrades. The client signs that host into its handshake,
  and the relay checks it (and the page's Origin) against `Host`, or, from a
  trusted proxy, against `X-Forwarded-Host`. Caddy sends an `https://`
  upstream the upstream's own address as `Host` and the browser's in
  `X-Forwarded-Host`, so with `-trusted-proxies` set it works as is (without
  it, add `header_up Host {host}`); nginx needs `proxy_set_header Host $host`.

Caddy, forwarding to mumble-neo on another machine with a self-signed
development certificate:

```caddyfile
voice.example.com {
	reverse_proxy https://192.168.1.10:8443 {
		transport http {
			tls_insecure_skip_verify
		}
	}
}
```

```sh
mumble-neo -trusted-proxies 192.168.1.20   # the Caddy host
```

nginx needs the upgrade headers spelled out:

```nginx
location / {
    proxy_pass https://192.168.1.10:8443;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
}
```

To give QUIC clients the fast path as well, give mumble-neo its own UDP port
or address:

- **A host with nothing else on 443**: publish 443/tcp + 443/udp and use
  `-acme-domains`, as in the compose example. The URL is
  `https://voice.example.com`; no proxy needed.
- **A host where Caddy (or another proxy) already owns 443/tcp for other
  sites**: either proxy `voice.example.com` through it as above (relay only,
  unless 443/udp is free for mumble-neo with `-public-url`), or leave the
  proxy alone and publish mumble-neo on another port, both protocols:
  `-p 8443:8443/tcp -p 8443:8443/udp`. The URL is then
  `https://voice.example.com:8443`. Use `-tls-cert`/`-tls-key` pointing at a
  certificate the proxy already obtains for that name (mount it read-only;
  mumble-neo reloads it when the file changes), or `-acme-domains` (TLS-ALPN-01
  on 8443 cannot be validated by Let's Encrypt, which only connects to 443, so
  with ACME on a non-443 port also expose `-acme-http-listen` on a port 80 that
  the proxy does not own, or use certificate files).
- **A separate address**: a second IP or host for voice, with 443 to itself.
- **A proxy that only speaks plain HTTP upstream** (a DedNets http export,
  for one): `-http-listen 127.0.0.1:50018 -trusted-proxies 127.0.0.1`. The
  same site and relay are served without TLS on that loopback port only;
  QUIC still needs its UDP port reachable, advertised with `-public-url`
  (an IP works: the development QUIC certificate is pinned by hash), and
  `-allowed-origins https://<the page's name>` since the page's origin then
  differs from the QUIC address.

`-public-url` overrides what `/api/v1/info` advertises if clients reach the
server under a name or port the HTTP request does not show (port mapping that
changes the number, NAT).

## Certificates

### Development (no TLS flags)

- **HTTPS (TCP)**: a self-signed certificate, generated once into
  `<data-dir>/tls/dev-cert.pem` and valid for a year. The browser warns once;
  accept it ("Advanced" → "Proceed"), and it is remembered.
- **QUIC (UDP)**: a short-lived self-signed ECDSA certificate held in memory,
  valid 13 days and rotated every 24 hours (browsers only accept pinned
  certificates valid for at most 14 days). `/api/v1/info` lists the SHA-256 of
  the current and the next one, and the web client passes them to
  `new WebTransport(url, {serverCertificateHashes})`, so the browser trusts it
  without a prompt. The client fetches `/api/v1/info` before every connection
  attempt, so rotation is invisible. Restarting the server generates new ones.

This is enough for a LAN: open `https://<server address>:8443`, accept the
warning once, and join.

### Production

Use a certificate browsers trust, for both listeners:

- `-tls-cert /path/fullchain.pem -tls-key /path/privkey.pem`: reloaded on
  `SIGHUP` and whenever the files change (checked every 10 s), so an external
  renewer (certbot, a proxy's certificate store) just works.
- `-acme-domains voice.example.com [-acme-email you@example.com]`: mumble-neo
  obtains and renews Let's Encrypt certificates itself, cached in
  `<data-dir>/acme`. Validation is TLS-ALPN-01 on the HTTPS port (which must be
  443 from the internet) or HTTP-01 on `-acme-http-listen` (port 80).

With a CA-issued certificate `certHashes` in `/api/v1/info` is empty and the
browser verifies the QUIC certificate normally.

## Firewall

Open the listen port for **TCP and UDP**:

```sh
# ufw
sudo ufw allow 8443/tcp
sudo ufw allow 8443/udp
# firewalld
sudo firewall-cmd --permanent --add-port=8443/tcp --add-port=8443/udp && sudo firewall-cmd --reload
```

Plus 80/tcp if you use `-acme-http-listen :80`, and 64738/tcp and 64738/udp
for classic Mumble clients (without the UDP rule they fall back to voice over
TCP). Cloud security groups and
home-router port forwards need the UDP rule as well; it is the one most often
forgotten. A symptom of blocked UDP is a connection status that says the
relay (TCP) instead of QUIC: everything works, voice just rides TCP.

QUIC benefits from larger UDP buffers on busy servers; quic-go logs a hint at
start when the kernel limit is low:

```sh
sudo sysctl -w net.core.rmem_max=7500000 net.core.wmem_max=7500000
```

## First admin

On the first start with an empty database the server logs a one-time token:

```
level=WARN msg="admin bootstrap token generated: …" admin_bootstrap_token=3f1c…
```

Open the web client, enter the token in the join screen's admin field, and
join: that browser identity is registered and added to the root channel's
`admin` group, and the token is spent. Alternatively pass
`-admin-token <secret>` to choose it, or `-admin-fingerprints <fp>` to make an
identity a permanent superuser (the fingerprint is shown on the join screen).

### Channels from a murmur

To carry over a murmur's channels, start the new server once (it creates
`neo.db`), stop it, and add each channel offline:

```sh
mumble-neo admin channel "Lobby"              # under root; prints its id
mumble-neo admin channel "Sub" -parent 1
```

## Updating

Replace the binary (or the image) and restart it on the same data directory.
Clients reconnect by themselves, and the web client updates itself; nobody has
to reload the page.

Each web build carries a build id (a hash over the bundle, in `index.html` as
`<meta name="neo-ui-build">` and in `ui-build.json`), and the server publishes
the id of the client it serves as `ui` in `GET /api/v1/info`
([protocol §1](protocol.md#get-apiv1info)). A page compares the two when it
loads, when its tab becomes visible again (or comes back from the browser's
back/forward cache), every 5 minutes while visible, and on every connection
attempt, the reconnect after your restart included. When they differ:

| The page is… | It… |
| --- | --- |
| on the join form | reloads at once |
| reconnecting (the usual case: the server restarted with a new build) | stops before joining with the old code, reloads, and joins the same server and channel again with the same name |
| in a live call (the check found the update first) | shows "Update ready" and keeps the call; it reloads and joins again once nobody has talked for 5 s and no screen share is on (yours or one you watch), or when the session drops, at the latest after 10 minutes; "Reload now" does it at once |

After the reload the page says "Updated to the latest version". The rejoin
carries no password or token of its own: it uses the remembered password when
the last join used one (*Remember password*), and otherwise stops at the
prefilled join form. The record of it lives in the tab's `sessionStorage` for
at most 2 minutes.

The reload adds `?_ui=<id>` to the URL (removed again on load), so a cache
that keys on the URL fetches `index.html` anew; the server sends it with
`Cache-Control: no-cache` and the hashed assets as immutable. **A reverse
proxy or CDN must not cache `index.html` longer than that** — or
`ui-build.json`, or `/api/v1/info`. If a reload still brings the old page, it
does not try again for that build for 10 minutes and shows "A new version is
available" with a Reload button instead of looping, and joining keeps working.

Only pages served by the server they join compare ids (a page joining another
server's address does not). `vite dev` builds have no id, so the dev server
never reloads itself.

## Health and monitoring

`GET /healthz` returns 200 with `{"status":"ok","version":…,"sessions":…,
"uptime_s":…,"store_ok":true}`, or 503 (`"degraded"`) when the database does
not answer. `mumble-neo -healthcheck` probes it locally.

## Backups

Everything is in the data directory: `neo.db` (plus `neo.db-wal` and
`neo.db-shm` while running) holds the server state. Copy it with the server
stopped, or use `sqlite3 neo.db ".backup backup.db"` while it runs. Losing
it loses channels, ACLs, registrations and bans; identities live in each
browser and are unaffected.

## Browser support

WebTransport and WebCodecs Opus are required: current Chrome, Edge and other
Chromium browsers, and Firefox. Safari is best effort. Browsers without
WebTransport get an explanation instead of the join screen; a browser that
cannot encode Opus can still join and listen.
