# Contributing to mumble-neo

Thanks for looking. Bug reports, fixes and features are welcome as GitHub
issues and pull requests at <https://github.com/thenets/mumble-neo>.

## Building and running

- The server and the web client: [Quick start](README.md#quick-start)
  (`make dev`, or `make web-dev` for UI work against the fake engine).
- The apps: the README's sections on the [Tauri desktop app](README.md#desktop-app-tauri),
  the [macOS](README.md#native-macos-app),
  [iPhone](README.md#native-iphone-app),
  [Windows](README.md#native-windows-app) and
  [Linux](README.md#native-linux-app) apps and the
  [Android app](README.md#android-app), each with its page in [docs/](docs/).
  The Windows and Linux apps are built and tested in VMs on a Mac host
  ([docs/windows.md](docs/windows.md), [docs/linux.md](docs/linux.md)).

## Checks

Run the tests that cover what you changed before you open a pull request.
GitHub Actions runs the Go, web and protobuf checks and the browser suites on
every pull request, and the Android and Tauri checks when a pull request
touches those apps ([docs/ci.md](docs/ci.md)); running the right suites
locally first saves a round trip.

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

Adding a dependency or a vendored file changes the third-party notices the
binaries ship: run `make notices` and commit `licenses/` with it
([docs/licensing.md](docs/licensing.md)). The `notices` gate suite fails
when they are stale.

## Security issues

Do not report them in a public issue: see [SECURITY.md](SECURITY.md).

## The public guard: nothing private in the tree or the history

The repository is public. `scripts/public-guard.sh` refuses what must not be
published, in files and in commit messages:

| rule | what it catches |
|---|---|
| `agent-session` | agent session trailers (`Claude-Session`) and links to private agent sessions (claude.ai code/chat/share, chatgpt.com, gemini) |
| `tracker-id`, `tracker-url` | private tracker IDs (`PREFIX-123`; prefixes in `PUBLIC_GUARD_TRACKERS`) and links to a `tasks.` tracker host |
| `home-path` | absolute home directories (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`); generic names such as `/home/user` or `/Users/you` pass |
| `private-ip` | RFC 1918 addresses, except the neutral ones: `192.168.1.x` for examples, `192.168.64.x` (macOS vmnet NAT) and `10.0.2.x` (QEMU, Android emulator) for the VMs, `10.0.0.x` |
| `private-key` | PEM private key blocks |
| `local:…` | your own regexes in `.public-guard.local` (see below) |

**Turn the hooks on once per clone** (worktrees share it): `make hooks`. It
sets `core.hooksPath=.githooks`, which runs the guard on the staged changes
(pre-commit), on the message (commit-msg) and on the commits being pushed
(pre-push). The commit-msg hook removes an agent session trailer by itself and
keeps the rest of the message as it was; anything else fails the commit with
the file and line, the rule, and how to fix it. `make public-guard` (or the
`public-guard` gate suite, which `make test-changed` selects for every change)
checks the tracked files and runs the guard's self-test; CI runs it on every
push, and on GitHub on pull requests too.

**Private names you must not publish** (host names, your LAN prefix, other
repository names): put them in `.public-guard.local` at the top of your
checkout, one extended regex per line. It is git-ignored, worktrees read the
main checkout's copy, and `.public-guard.local.example` shows the format.

**A legitimate hit** (a test that needs an address from another private
range): prefer a neutral example; if it really must stay, add a
`path-glob<TAB>regex` line to `.public-guard.allow`, where the regex matches
the text the rule caught. Don't use `--no-verify` to get past the guard: CI
runs it again.

Other modes, for debugging: `scripts/public-guard.sh staged`, `message
<file>`, `commits <range>` (e.g. `origin/main..HEAD`).
