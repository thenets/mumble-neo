# Security policy

## Supported versions

| Version | Supported |
|---|---|
| The latest release on <https://dist.thenets.org/mumble-neo/> (stable or beta channel) | yes |
| `main` | yes |
| Anything older | no: update first, and check whether the problem is still there |

The server and all clients are released together from `main`; a fix goes
into `main` and the next release.

## Reporting a vulnerability

Please do not open a public issue or pull request for a security problem.
Report it privately, by either of:

- email to **luiz@thenets.org**, or
- GitHub's private vulnerability reporting, on the repository's
  **Security** tab ("Report a vulnerability").

Include what you can of:

- the component (server, web client, one of the apps, the update path) and
  the version or commit;
- what an attacker can do, and what they need first (network position, an
  account, a crafted server, local access);
- steps to reproduce, or a proof of concept;
- any configuration that matters (flags, a reverse proxy, the platform).

## What to expect

- An acknowledgement within a week.
- An assessment, and a plan for a fix if it is one, as soon as the problem
  is understood. You will be kept informed while it is worked on.
- Once a fixed release is out, the fix and its advisory are made public. You
  are credited, unless you prefer not to be.

This is a project maintained in spare time, with no bug bounty.
