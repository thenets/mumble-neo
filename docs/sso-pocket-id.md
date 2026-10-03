# Single sign-on with Pocket ID

The gateway can sign people in through an OpenID Connect provider. It is built
and tested against [Pocket ID](https://pocket-id.org), a passkey-only provider
(`make e2e-sso` runs a real one with real passkeys); any standard OIDC provider
works the same way.

The gateway is the OIDC client: authorization code flow, always with PKCE. The
browser never holds a token, only an encrypted HttpOnly cookie (`mn_session`).

## What signing in does

| | Guest | Signed in |
|---|---|---|
| Mumble name | typed in the join form | **locked** to the Pocket ID username |
| Server password | must type it | supplied by the gateway |
| Identity on murmur | anonymous | a **persistent certificate**: can be registered, given ACLs, made admin |
| Pocket ID groups | none | sent as Mumble **access tokens** (`#group` in ACLs) |

The certificate and the tokens are sent **only to servers in the gateway's
configured list**, never to an arbitrary address typed into the browser. The
locked name applies everywhere.

## Modes

| `MUMBLE_NEO_SSO_MODE` | Who can use the gateway |
|---|---|
| `off` | everyone, as without SSO; the default when no issuer is set |
| `optional` | guests too; the default when an issuer is set |
| `required` | signed-in users only; the app shows a sign-in screen, and `/ws` and `/api/servers` answer 401 to anyone else |

In `optional` and `required` modes the configured server password is supplied
**only for signed-in users**; guests must type it in the join form, which shows
the field only when it is needed. In `off` mode the configured password applies
to everyone, as before.

## 1. Set up Pocket ID

Skip to step 2 if you already run Pocket ID. In the
[all-in-one compose file](examples/compose.yaml) it is already defined. Run
`docker compose up -d caddy pocket-id`, then:

1. **Create the first admin.** Open `https://id.example.com/setup` and follow
   it; Pocket ID registers a passkey for the admin account.
2. **Create the OIDC client.** Open **Administration → OIDC Clients → Add OIDC
   Client**:
   - **Name**: `mumble-neo`.
   - **Callback URL**: the gateway's public URL plus `/auth/callback`, for
     example `https://voice.example.com/auth/callback`. This is the URL the
     browser uses, so behind a proxy it is the proxy's URL. It must match
     `MUMBLE_NEO_OIDC_REDIRECT_URL` exactly.
   - Leave it a confidential client, and copy the **client ID** and **secret**.
     A public client (no secret) also works, since PKCE is always used; leave
     the secret empty then.
   - Optional: **Logout Callback URL** `https://voice.example.com/`, if you set
     `MUMBLE_NEO_OIDC_PROVIDER_LOGOUT=true`.
   - Optional: **Allowed user groups**, if only some users may sign in at all.
     The gateway itself does not filter by group.
3. **Create users and groups.** Add users (Pocket ID can give each one a one-time
   sign-up link to register their passkey), and put them in **User Groups** for anything to gate with Mumble ACLs,
   for example a group `mods`. Pocket ID puts groups in the token when the
   `groups` scope is requested, which the gateway does by default.

## 2. Configure the gateway

| Variable | Value |
|---|---|
| `MUMBLE_NEO_SSO_MODE` | `required` (or `optional` to keep guests) |
| `MUMBLE_NEO_OIDC_ISSUER` | `https://id.example.com`, Pocket ID's base URL |
| `MUMBLE_NEO_OIDC_CLIENT_ID` | from step 1 |
| `MUMBLE_NEO_OIDC_CLIENT_SECRET` | from step 1; keep it in the environment, never on the command line |
| `MUMBLE_NEO_OIDC_REDIRECT_URL` | `https://voice.example.com/auth/callback` |
| `MUMBLE_NEO_OIDC_PROVIDER_NAME` | `Pocket ID`; the button reads "Sign in with Pocket ID" |
| `MUMBLE_NEO_DATA_DIR` | already `/data` in the image; a persistent directory otherwise |
| `MUMBLE_NEO_PASSWORD` | the murmur server password, if it has one |

The defaults fit Pocket ID: scopes `openid,profile,email,groups`, the name from
`preferred_username` (falling back to the email's local part, then the subject),
groups from `groups`, and sign-ins that last 24 hours. All are listed in
[configuration.md](configuration.md#single-sign-on).

With the binary instead of the container:

```sh
MUMBLE_NEO_OIDC_CLIENT_SECRET=... ./gateway/bin/mumble-neo-gateway \
  -mumble mumble.example.com:64738 -password server-password \
  -sso-mode required \
  -oidc-issuer https://id.example.com \
  -oidc-client-id 2f6c... \
  -oidc-redirect-url https://voice.example.com/auth/callback \
  -oidc-provider-name "Pocket ID" \
  -data-dir /var/lib/mumble-neo
```

The gateway checks all of this at startup, including OIDC discovery against the
issuer, and refuses to start with a message saying what to fix. The gateway
must reach the issuer at the same URL browsers use; in the compose example a
network alias makes `id.example.com` resolve to Caddy inside the network.

## 3. Check it

1. `curl https://voice.example.com/api/me` returns
   `{"mode":"required","authenticated":false,…,"providerName":"Pocket ID"}`.
2. Open `https://voice.example.com`: a sign-in screen. Sign in with your
   passkey; you come back with your name shown and locked, and no password
   field.
3. Join. The gateway logs `browser joined mumble server` with your username at info level.

## Mumble permissions from Pocket ID groups

A user in the Pocket ID group `mods` connects with the access token `mods`, so
a murmur channel ACL can grant on `#mods`. In the desktop Mumble client,
connected as SuperUser (or an admin): right-click the channel → **Edit** →
**ACL**, and add:

| Group | Applies to | Deny | Allow |
|---|---|---|---|
| `all` | this channel, sub-channels | Enter | |
| `#mods` | this channel, sub-channels | | Enter |

Later entries win, so the `#mods` grant overrides the blanket deny. Tokens
compare without case, so `#mods` matches a group named `Mods`. Someone not in
the group who tries to enter sees "You don't have permission to enter …".

## Registering users on murmur

Signed-in users connect with their own certificate, so murmur can register
them like desktop users, keeping their ACL membership, admin rights, comment and
avatar. While the user is connected, an admin using the desktop client
right-clicks them and chooses **Register**. Their next sign-in, from any browser
and after gateway restarts, is the same registered user.

To make someone a murmur admin, register them, then add them to the root
channel's `admin` group in the ACL editor.

## Behaviour to know about

- **Signing in twice.** murmur keeps one session per certificate. Joining from
  a second tab or device closes the first, which shows "You signed in from
  another tab or device, so this session was closed" and does not reconnect.
- **Revocation is not instant.** The cookie holds the name and groups as they
  were at sign-in until it expires (`MUMBLE_NEO_SESSION_TTL`, 24 hours by
  default, at most a week). Removing someone from a group, or disabling them in
  Pocket ID, takes effect at their next sign-in or when the session expires; a
  connected Mumble session lasts until it disconnects. A shorter TTL revokes
  sooner, at the cost of more sign-ins. Signing out clears the cookie at once.
- **Names.** A guest cannot take the name of a signed-in user who is connected
  to the same server. Once that user is registered on murmur, nobody else can
  use the name at all.
- **Logs** carry the username and subject of who joins, never tokens, cookies
  or the client secret.

## The data directory

`/data` (or `-data-dir`) holds `session.key` and `certs/`.

- **`certs/`** has one certificate per user, keyed by Pocket ID's issuer and
  user ID, not by username, so renaming a user keeps their certificate. **Losing
  it orphans every murmur registration**: murmur ties a registered user to their
  certificate, and a new one is a stranger refused under the old name. Back it
  up. A damaged file is reported, never regenerated.
- **`session.key`** encrypts and signs the cookies. Anyone who can read it can
  forge a session for anyone, so it must be readable only by the gateway's user:
  the gateway creates it `0600`, and refuses to start if it is readable by group
  or others, or is a symlink. If it may have been read, delete it to rotate (and
  everyone signs in again); otherwise `chmod 600` it.

## Origins and `-allow-any-origin`

With SSO on, the gateway refuses to start with `-allow-any-origin`. The cookie
is `SameSite=Lax`, which keeps it off requests from another *site*, but a
sibling subdomain is the same site: with the origin check off, a page on
`evil.example.com` could open the gateway's websocket with a signed-in user's
cookie and join as them, with their certificate, their group tokens, and the
channel's audio. Nothing needs the flag: behind a proxy, forward the `Host`
header ([deployment.md](deployment.md#https-and-the-reverse-proxy)).

## Troubleshooting

| Symptom | Cause |
|---|---|
| Gateway exits: `OIDC discovery at … failed` | The gateway cannot reach the issuer URL from where it runs. Check DNS from inside the container; in compose, the alias on the proxy. A self-signed issuer certificate is not trusted. |
| Pocket ID: "invalid callback URL" | The client's Callback URL differs from `MUMBLE_NEO_OIDC_REDIRECT_URL`: scheme, host, port and path must match exactly. |
| Signed in, but back at the sign-in screen | The cookie is not being kept. Over plain HTTP with an `https` redirect URL, cookies are marked `Secure` and the browser drops them; use HTTPS end to end. |
| Can't enter a group-gated channel | Check `/api/me`: are the groups there? If not, the `groups` scope or claim is missing. Group changes apply at the next sign-in. |
| "Wrong certificate or password for existing user" | The name is registered on murmur to a different certificate, usually because `certs/` was lost or the user registered from a desktop client first. Restore the backup, or have an admin unregister the old registration. |
| `403` on `/ws` | The proxy rewrote `Host`; see [deployment.md](deployment.md#https-and-the-reverse-proxy). |
