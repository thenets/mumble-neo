# Contributing to mumble-neo

Thanks for looking. Bug reports, fixes and features are welcome as GitHub
issues and pull requests at <https://github.com/thenets/mumble-neo>.

## Building and running

- The server and the web client: [Quick start](README.md#quick-start)
  (`make dev`, or `make web-dev` for UI work against the fake engine).
- The apps: the README's sections on the [desktop app](README.md#desktop-app),
  the [macOS](README.md#native-macos-app),
  [Windows](README.md#native-windows-app) and
  [Linux](README.md#native-linux-app) apps and the
  [Android app](README.md#android-app), each with its page in [docs/](docs/).
  The Windows and Linux apps are built and tested in VMs on a Mac host
  ([docs/windows.md](docs/windows.md), [docs/linux.md](docs/linux.md)).

## Checks

Run the tests that cover what you changed before you open a pull request.
The public repository has no CI of its own yet ([docs/ci.md](docs/ci.md)).

- `make test-changed DRY_RUN=1` lists the suites that cover your change
  (since `origin/main`), and why; `make test-changed` runs them.
- Or run them one at a time: `cd web && npx vitest run <files>`,
  `go test ./<pkg>/...` in `server/`, then the browser suite for your area
  by name (`make e2e-admin`, `make camera-ui`, …; the list is in
  [Testing](README.md#testing)). The browser suites need `make server` first.
- `make gate` runs everything; it is heavy, and the maintainer runs it before
  merging.

## Features land in the web client first

A new feature is built and settled in the web client (`web/`, with what it
needs in `server/`, `proto/` and [docs/protocol.md](docs/protocol.md))
before any native client gets it. A change to the wire stays compatible
with clients that do not have the feature yet (a capability string, fields
older clients ignore). The native clients follow in separate pull requests.

## Pull requests

- One topic per pull request, with tests for what it changes (a failing test
  first, for a bug).
- Keep the docs true: update `docs/` and the README when behaviour changes.
- Don't add `rm -rf` to scripts or Makefile recipes; use
  `scripts/lib/safe-rm.sh` (see [CLAUDE.md](CLAUDE.md#deleting-files-no-bare-rm--rf)).

## Licence

mumble-neo is under the BSD-3-Clause licence ([LICENSE](LICENSE)). By
sending a contribution you agree that it is released under the same licence.

## Security issues

Do not report them in a public issue: see [SECURITY.md](SECURITY.md).
