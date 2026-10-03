# mumble-neo documentation

Setting it up:

- **[Deploying mumble-neo](deployment.md)**: from nothing to a running server.
  An all-in-one Docker Compose setup with HTTPS and single sign-on, the
  container on its own, or the binary; the voice UDP port and public IP;
  reverse proxies; the LAN; locking it down; upgrades.
- **[Single sign-on with Pocket ID](sso-pocket-id.md)**: creating the OIDC
  client, configuring the gateway, Mumble permissions from Pocket ID groups,
  registering users, and troubleshooting.
- **[Configuration reference](configuration.md)**: every flag, its environment
  variable and default, and what is checked at startup.
- **[CI and the container image](ci.md)**: the Forgejo workflow, the Harbor
  robot account and secrets, the runner, and releasing.
- **[Examples](examples/)**: `compose.yaml`, `Caddyfile` and `.env.example`
  for the all-in-one deployment.

Design notes:

- [Screen sharing](screen-sharing.md): the implementation plan and what
  measurement changed about it.

How the gateway works, and the test suites that prove it, are in the
[top-level README](../README.md).
