# mumble-neo

## New features: the web version first

A new feature is developed and polished in the web client (`web/`, with
whatever it needs in `server/`, `proto/` and `docs/protocol.md`) first, and
only there.

- Don't implement it in the native clients (`macos/`, `windows/`, `linux/`,
  `dotnet/`, `desktop/`, `desktop-tauri/`, `android/`) in the same piece of
  work. They follow once the web version has settled, as separate work, when
  asked.
- Keep the wire change compatible with clients that do not have the feature
  yet (a capability string, fields older clients ignore).

## Landing work: always push to `origin main`

Finished work goes to `origin main`; nothing is left only on a local or
side branch.

- Work on a branch or worktree when that helps, but merge it into `main` and
  `git push origin main` as the last step. Don't ask first, and don't open a
  pull request.
- Before pushing, run the checks described in "Test strategy" below. Don't
  push a red tree.
- If `origin/main` moved meanwhile, fetch and merge it (no force-push), check
  again, then push.

## Test strategy: single suites in the worktree, the full gate after the merge

The suites are heavy (headless Chromium, real servers, audio and video
timing), and several agents often work at once on this one machine. Running
full gates side by side overloads it: timing checks fail, and every run
gets slower. So the work is split:

- **Sub-agents, in their worktrees**, run tests *individually*: one suite
  at a time, only the ones that cover what they changed. That means the
  unit tests they touch (`cd web && npx vitest run <files>`, `go test
  ./<pkg>/...`), then the one or two browser suites for their area, by name
  (`make photo-viewer`, `make e2e-admin`, …).
  - `make test-changed DRY_RUN=1` lists which suites those are.
  - Use non-default ports (`*_PORT=` variables), and run `make server`
    before a real-server suite.
  - A sub-agent does **not** run `make gate`, `make e2e-all`, `make
    test-changed` (which runs its pick in parallel) or load generators.
    For red-green, re-run just the suite under test.
- **The coordinator, after merging the worktree(s) into `main`**, runs the
  whole gate once: `make gate`, which builds once and runs everything
  `JOBS` at a time. When several agents land close together, merge them all
  first and gate once.
  - A failure there is fixed on `main`, with the failing suite re-run alone.
    Then the gate runs again before the push.
- A small change made directly on `main`, with no sub-agent, may push after
  `make test-changed`, as long as no other heavy run is going on.

## The tools: `make gate` and `make test-changed`

The full gate is `make gate` (build once, then Go, vitest, the lab and
fake-engine suites and every browser suite, `JOBS=6` at a time, with a
summary table and a log per suite in `.gate/logs/`); `make gate
SUITES="e2e go theme-ui"` runs a subset (`scripts/gate.sh --list`).
`make test-changed` runs only the parts of it that cover
what changed since `origin/main` (committed, staged, unstaged and untracked),
and prints each file, the targets it selected and why, then runs them
through `scripts/gate.sh`:

- `make test-changed DRY_RUN=1` (or `node scripts/affected.mjs --dry-run`)
  shows the selection without running it; `BASE=<ref>` compares with
  something else; `KEEP_GOING=1` runs every target after a failure.
- For a parallel runner: `node scripts/affected.mjs --prereqs` prints the
  build step to run first (`server`), `--list` the targets, one per line.
- It is fail-safe: the Makefile, `web/integration/run.sh` / `harness.mjs`,
  `package(-lock).json`, `go.mod` / `go.sum`, the Vite / TS configs, a proto
  change and any file no rule claims select the full gate.
- The rules live in `scripts/affected.mjs`: import graphs of each page and
  suite script, `go list -deps` for the server, and two hand maps (`UI_AREAS`,
  `SERVER_AREAS`). When you add a suite, add it to the tables there; when you
  add a feature area with its own suite, give it a `UI_AREAS` rule.

Policy, besides the strategy above:

- The full gate, not test-changed, before a release tag or deploy, and
  whenever the selection says it is the full gate anyway.
- CI runs `go`, `web`, `proto` and `e2e-all` on every push; it does not run
  the lab and fake-engine suites (`vista-lab` … `classic-ui`), so a change
  that skipped one of those locally is only caught by the next full gate.
- Go: `make test` and `go-test` use go test's cache, so only packages whose
  inputs changed re-run; `make integration` passes `-count=1` and always
  re-runs (about 2.5 minutes), so test-changed selects it only when a package
  in its build changed.

## Deleting files: no bare `rm -rf`

Don't run `rm -rf`, by hand or in a script or Makefile recipe.

- **Build products of the macOS app:** `swift package clean` (or `macos/scripts/cache-guard.sh`).
- **A directory in a script:** source `scripts/lib/safe-rm.sh`, then:
  - `safe_rm_dir <dir> <root>`. It refuses anything empty, relative, a symlink, or not strictly inside `<root>`.
  - For scratch space, `safe_mktemp_dir` plus `trap 'safe_rm_tmp "$tmp"' EXIT`.
- **Tracked files:** `git rm` / `git clean -n` first, so the change is reviewable.
- **Anything else** (a VM folder, a data directory): ask first, and name the exact path.
