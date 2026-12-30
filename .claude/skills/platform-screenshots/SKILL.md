---
name: platform-screenshots
description: Refresh the screenshots of Mumble Neo shown per platform on https://dist.thenets.org/mumble-neo/ (the macOS, Windows, Linux, Android and Docker tabs) - retake them from the current tree in the demo scene, for one platform or all, by fanning out one Opus agent per platform, then commit, push and run `dist regen`. TRIGGER when the user asks to take, retake, refresh or update the screenshots / photos / pictures of the app for dist, for the download page, for a platform tab ("refresh the Windows screenshots", "new screenshots for all platforms", "the Android pictures are outdated"), or after a UI change they want shown on the page. Do NOT trigger for test evidence screenshots of a feature, for a tutorial video (record-tutorial), or for editing the page's text (docs/about.md).
---

# Platform screenshots for dist.thenets.org

Each platform tab of the app's page shows three pictures, all taken in the
same demo scene (server "Neo Demo", viewer "Sam" in "Game night", bots Ana,
Bruno, Carla, Diego…): `call`, `chat` and `settings`.

| Platform (`dist.toml`) | Script | Runs in |
|---|---|---|
| `docker` (the web client) | `scripts/shots/web.mjs` | headless Chromium on the host |
| `android` | `scripts/shots/android.mjs` | a temporary emulator, created and deleted by the script |
| `windows` | `scripts/shots/windows.mjs` | UTM VM `mumble-neo-win` |
| `linux` | `scripts/shots/linux.mjs` | Tart VM `mumble-neo-linux` |
| `macos` | `scripts/shots/macos.mjs` | Tart VM `mumble-neo-mac` |

`scripts/shots/run.sh <platform>...` runs them; each writes
`docs/shots/<platform>/{call,chat,settings}.png`. **`docs/screenshots.md`
is the reference** (the scene, each script's requirements and traps): read
it before starting, and update it when something there turns out wrong.

## The process

1. **Scope.** The platforms the user named, or all five. Fetch `origin/main`
   and work from an up-to-date `main`; say so if the tree has uncommitted
   changes that would show in the pictures.
2. **Build once:** `make server` (the scene runs the Rust server,
   `core/target/release/mumble-neo`).
3. **Fan out one agent per platform** (Agent tool, `model: "opus"`, no
   worktree: the scripts only write `docs/shots/<platform>/`, so agents do
   not collide). Give each agent the brief below. Scheduling, on this 24 GB
   machine:
   - **Group A, in parallel:** `docker`, `android`, and the first VM
     platform. Give each a different `SHOTS_PORT` (18473, 18573, 18673…),
     since every script starts its own scene (the macOS one runs its scene
     inside the guest).
   - **Group B, the VM platforms, one at a time:** `windows`, `linux`,
     `macos`. Only one VM may run at once; the Windows VM is the one that is
     normally up, so do it first and bring it back up last. Each agent holds
     that VM's lock (`windows/vm/lock.sh`, `linux/vm/lock.sh`) and stops a VM
     it started. Start the next VM agent only when the previous one has
     reported.
   - Check `memory_pressure` before starting a VM agent; if another session
     is running a gate, wait for it rather than racing it.
4. **Review every picture yourself** (Read each PNG) when an agent reports.
   Reject and send the agent back (SendMessage) for: a dialog, toast, update
   banner or trust prompt; a real name, host name or LAN address; Ana not
   shown talking in `call`; the conversation missing or cut in `chat`; a
   desktop instead of the window; dark theme; a blank or half-drawn window.
   Compare with the committed picture (`git diff --stat`, then look): a
   platform whose pictures did not visibly change needs no commit.
5. **Publish right away** (the user's standing choice for this skill; no
   need to ask):
   - `dist regen --app-config dist.toml --dry-run` checks `dist.toml` and
     the images (each at most 5 MiB, 8 per platform).
   - Commit only `docs/shots/…` (and `dist.toml` or `docs/screenshots.md` if
     they changed), `make test-changed DRY_RUN=1` should select nothing,
     then `git push origin main`.
   - `dist regen --app-config dist.toml`, then open
     `https://dist.thenets.org/mumble-neo/` (curl) and confirm the new
     `shot-<sha>` names are there.
6. **Report:** which platforms were retaken, which were unchanged, anything
   an agent could not do, and the page URL.

A script that fails because the app changed (a selector, a test hook, a
window that moved) is fixed in the script, in the same run; a change to app
code follows the repo's normal rules (single suite in the agent, the gate
before the push).

## The brief for each platform agent

Fill in the platform, the port, and for a VM platform whether the VM is
already running.

> You are in the mumble-neo repo. Read CLAUDE.md and `docs/screenshots.md`,
> then the comment block at the top of `scripts/shots/<script>`.
> Retake the <platform> screenshots: `SHOTS_PORT=<port> scripts/shots/run.sh
> <platform>`. It must write `docs/shots/<platform>/call.png`, `chat.png`
> and `settings.png`.
> - Look at each picture (Read tool). They go on a public product page:
>   Sam in Game night, light theme, Ana shown talking in `call`, the whole
>   conversation in `chat`, no dialogs, toasts, banners or prompts, no real
>   names, host names or addresses, the app's window only.
> - If the script fails or a picture is wrong, find out why, fix the script
>   (not the picture) and run it again. Change app code only if there is no
>   other way, and say so.
> - Nothing may be audible on the host. Hold the VM's lock while you drive
>   it; run no other VM; leave the machine as you found it (for Windows: the
>   VM running and muted; for Linux and macOS: the VM stopped if you started
>   it; for Android: no emulator and no AVD left).
> - Do not commit, push, run `dist`, or touch `dist.toml`.
> Report: whether the three pictures are good, what you had to fix (files),
> and anything you could not do.

## Adding a platform or a fourth picture

`docs/screenshots.md`, "The contract for a platform script". A new picture
needs its path added to `[platforms.<platform>] screenshots` in `dist.toml`.
