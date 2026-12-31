# Design prototypes

> **Historical note.** These prototypes predate the QUIC rewrite. They were drawn
> against the old WebRTC gateway, so anything they say about the transport, the
> gateway or "audio slots" is historical: the current client speaks WebTransport
> to one Go server and plays every speaker separately. The visual language
> (tokens, layout, components) still matches `web/src/styles.css`.

Two UI prototypes for Mumble Neo, authored with
[OpenDesign](https://github.com/nexu-io/open-design) driven by OpenCode.

| File | Surface | Status |
| --- | --- | --- |
| `prototypes/index.html` | Main conversation area (rail, chat, members, voice bar) | Prototypes the **existing** UI |
| `prototypes/settings.html` | Settings page | **New** — nothing like it exists today |

Both are static, self-contained HTML. No build step, no dependencies, no network.

## Viewing

Open them directly in a browser, or through the OpenDesign web UI:

```bash
xdg-open design/prototypes/index.html
xdg-open design/prototypes/settings.html
```

## design-system/

The OpenDesign design-system package that both prototypes are bound to. It is a
1:1 extraction of the tokens already in `web/src/styles.css`, plus the prose
rules that the stylesheet implies but does not state.

```
design-system/
├── manifest.json   OpenDesign package manifest (canonical file names)
├── metadata.json   catalog metadata; status: published
├── DESIGN.md       the brand contract agents read
└── tokens.css      the semantic token bindings
```

`tokens.css` maps the OpenDesign schema tokens (`--bg`, `--fg`, `--accent`,
`--text-base`, …) onto the app's own variables (`--bg-deepest`, `--text`,
`--accent`, …), which are preserved verbatim. Nothing in either prototype
introduces a colour, size, radius or duration that is not already in
`web/src/styles.css`.

The one rule worth restating, because it is the whole product: **green
(`--success`, `#3ba55d`) means speaking and nothing else.** It is the only
animated element in the interface, because in a voice UI the ring is the fastest
signal available.

## icons/

Unlike the prototypes, `icons/` is live: the app icon and the tray and badge
icons the native apps build in, committed. `art.mjs` is the source: a glass
microphone, white, on a solid blue tile (`#0B6BCB`) with a green glow in the
lower left corner, and a flat, heavier version of it for 16 to 32 px.
`icon.svg` is written from it; `icon.png` (512 px) goes into the
Linux Flatpak and AppImage and onto dist.thenets.org (`dist.toml`);
`app-icons/` holds the 256 px window icon (also the Tauri picker's logo), the
`tray-<state>.png` icons the Windows and Linux apps ship, and the unread
badges; `icon.ico` and `icon.icns` wrap the same PNGs. `make app-icons`
(`icons/icons.mjs`, Playwright from `web/node_modules`) renders them all
again; run it only to change the art. The Android and iOS icons have their
own generators (`android/scripts/icons.mjs`, `ios/scripts/icons.mjs`) that
draw from the same `art.mjs`, and the macOS and Tauri apps keep copies made
from `icons/`: after changing the art, run `make android-icons`,
`make ios-icons`, `make macos-icon` and `make desktop-tauri-icons` too.

## Relationship to `web/src/`

The conversation prototype is a faithful rendering of what the app already does —
it is a fidelity check on the existing CSS, not a proposal. Where it departs from
`web/src/styles.css`, the departure is commented inline in the HTML.

The settings page is the proposal. It introduces a settings surface that does not
exist: there is no settings UI, no persisted preference, and no `localStorage`
anywhere in `web/src` today. Every control on that page is new work, and two of
its rows (`Transport`, `Audio slots`) are marked read-only because they were owned
by the gateway's CLI flags rather than the client (historical: the shipped
settings page shows `Transport` and `Codec`, read from the session).

Both prototypes preserve the 900px breakpoint exactly: the rail narrows to 200px
and the member list disappears. No mobile layout and no hamburger were added,
because the app has neither.

## Regenerating

OpenDesign keeps its own copy of both the design system and the prototype
project:

```bash
export PATH="$HOME/.local/bin:$PATH"
od                                     # start the daemon
od project list
od files list 35a3f7f7-0ed8-44a3-ba1f-9774d56f6cf5
```

The files under `design/` are the copies worth keeping in version control.