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
