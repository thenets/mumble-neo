# Deploying mumble-neo

mumble-neo is one program. It serves the web client and the voice server on
**one port, over both TCP and UDP** (8443 by default):

| Port | Protocol | What uses it |
|---|---|---|
| 8443/tcp | HTTPS (HTTP/1.1, HTTP/2) | loading the web page, `/api/v1/info`, `/healthz` |
| 8443/udp | HTTP/3 + WebTransport (QUIC) | the session itself: control messages, voice, avatars and attachments |

There is no TCP fallback. A client whose network blocks UDP to the server can
load the page but cannot join. Open both, with the same number.

There is no database server, no TURN server and no Mumble server to run next
to it: state is one SQLite file in the data directory.

## The binary

```sh
make server                         # builds server/bin/mumble-neo, web client embedded
./server/bin/mumble-neo -listen 0.0.0.0:8443 -data-dir /var/lib/mumble-neo
```

It is a static binary (no cgo), so it runs on any Linux of the same
architecture. A minimal systemd unit:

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
  -v mumble-neo:/data \
  quay.io/dednets/mumble-neo:latest
docker logs mumble-neo 2>&1 | grep admin_bootstrap_token   # first start only
```

The image (linux/amd64 and linux/arm64) is distroless, runs as uid 65532,
keeps its state in the `/data` volume, and sets
`MUMBLE_NEO_LISTEN=0.0.0.0:8443` and `MUMBLE_NEO_DATA_DIR=/data`. Configure it
through `MUMBLE_NEO_*` variables ([configuration.md](configuration.md)). Its
`HEALTHCHECK` runs `mumble-neo -healthcheck`, which reads the same
environment, so it follows a changed `MUMBLE_NEO_LISTEN`.

Pin a release or a commit tag in production; `latest` follows `main`.

### Compose

[examples/compose.yaml](examples/compose.yaml) is a complete deployment:

```yaml
services:
  mumble-neo:
    image: quay.io/dednets/mumble-neo:latest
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
    volumes:
      - mumble-neo-data:/data
volumes:
  mumble-neo-data:
```

### Why there is no reverse proxy in front

mumble-neo terminates TLS itself, on TCP **and** on UDP, with the same
certificate. A reverse proxy such as Caddy, nginx or Traefik can forward the
HTTPS page, but not the WebTransport session: browsers open it over HTTP/3
straight to the address in `/api/v1/info`, and proxying it would need a proxy
that relays WebTransport (Caddy, for one, does not). Forwarding raw UDP to
the container does not help either unless the proxy also gives up TLS on that
port.

So give mumble-neo its own port or its own address:

- **A host with nothing else on 443**: publish 443/tcp + 443/udp and use
  `-acme-domains`, as in the compose example. The URL is
  `https://voice.example.com`.
- **A host where Caddy (or another proxy) already owns 443/tcp for other
  sites**: leave the proxy alone and publish mumble-neo on another port, both
  protocols: `-p 8443:8443/tcp -p 8443:8443/udp`. The URL is
  `https://voice.example.com:8443`. Use `-tls-cert`/`-tls-key` pointing at a
  certificate the proxy already obtains for that name (mount it read-only;
  mumble-neo reloads it when the file changes), or `-acme-domains` (TLS-ALPN-01
  on 8443 cannot be validated by Let's Encrypt, which only connects to 443, so
  with ACME on a non-443 port also expose `-acme-http-listen` on a port 80 that
  the proxy does not own, or use certificate files).
- **A separate address**: a second IP or host for voice, with 443 to itself.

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

Plus 80/tcp if you use `-acme-http-listen :80`. Cloud security groups and
home-router port forwards need the UDP rule as well; it is the one most often
forgotten. A symptom of blocked UDP is a page that loads but a join that
times out.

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
