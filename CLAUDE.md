# mumble-neo

## Landing work: always push to `origin main`

Finished work goes to `origin main`; nothing is left only on a local or
side branch.

- Work on a branch or worktree when that helps, but merge it into `main` and
  `git push origin main` as the last step. Don't ask first, and don't open a
  pull request.
- Before pushing, run the checks that cover what changed (`make test`,
  `make integration`, `make proto-check`, and the browser suites for UI or
  engine work, e.g. `make e2e-all`). Don't push a red tree.
- If `origin/main` moved meanwhile, fetch and merge it (no force-push), check
  again, then push.

## Which checks: affected locally, the full gate before a release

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

Policy:

- Before each push: `make test-changed` (always green before pushing).
- The full gate instead, locally, before a release tag or deploy, after a
  large merge, and whenever the selection says it is the full gate anyway.
- CI runs `go`, `web`, `proto` and `e2e-all` on every push; it does not run
  the lab and fake-engine suites (`vista-lab` … `classic-ui`), so a change
  that skipped one of those locally is only caught by the next full gate.
- Go: `make test` and `go-test` use go test's cache, so only packages whose
  inputs changed re-run; `make integration` passes `-count=1` and always
  re-runs (about 2.5 minutes), so test-changed selects it only when a package
  in its build changed.
