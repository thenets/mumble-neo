# Vista design system (`web/src/vista/`)

The shared layer of the Windows Vista Aero UI: tokens, primitive CSS and a
few React primitives. Screens import from here instead of re-declaring
gradients. The values come from the design mocks (the `.dc.html` canvas:
every screen in a light and a dark artboard, MainLight / Main, Join /
JoinDark, Settings / SettingsDark, Admin / AdminDark, Controls /
ControlsDark, ImageViewer / ImageViewerDark, MobileLight / Mobile,
MobileJoinLight / MobileJoin; the "Measured Vista Aero control values",
"Dark theme" and "Darker glass for the dark theme" blocks win over earlier
ones).

See every primitive live: `make vista-lab` (headless check + screenshots), or
open `/vista-lab.html` on the dev server (`cd web && npx vite --host 0.0.0.0`).

## Files

| File | What |
|---|---|
| `index.css` | Entry: imports the three below. Imported once in `main.tsx`, after `styles.css` and `dialogs.css`. |
| `fonts.css` | Open Sans `@font-face` (vendored in `web/vendor/open-sans`, no CDN). |
| `tokens.css` | Palette tokens on `:root`; role tokens under `.v-light` / `.v-dark`. |
| `primitives.css` | All `v-*` classes. |
| `index.ts` | React exports. |
| `GlassWindow.tsx`, `Wallpaper.tsx`, `Menu.tsx`, `Select.tsx`, `SegmentedDock.tsx`, `LiveBadge.tsx`, `BusyRing.tsx`, `icons.tsx` | Components. |
| `useGlassLeak.ts`, `glassLeak.ts` | Glass colour leak (DOM hook / pure maths, tested). |
| `menuModel.ts` | Menu and dropdown keyboard models (pure, tested). |
| `lab/` | The lab page (`web/vista-lab.html`) and its Playwright check. |

## Themes: `.v-light` and `.v-dark`

Every screen comes in both themes, chosen in Settings > Appearance > Theme
(`theme` setting: `'system'` (default) follows the device's
`prefers-color-scheme`, live; `'light'`; `'dark'`). `settings/theme.ts`
resolves it: `useTheme()` gives `'light' | 'dark'`, `themeStore` holds it,
and `<html>` carries `data-theme` and `color-scheme`. `main.tsx` starts it
before the first render, so a reload paints the stored theme from the first
frame (no flash).

Screens put the theme's class on their surfaces: `className={`v-${theme}`}`
(the phone layout, the phone sign-in, menus, flyouts, info bars, toasts).
`GlassWindow` does it for its client area (and its toolbar row) by itself:
its `client` defaults to the app's theme; pass `client="light|dark"` only to
force one (the lab). The class sets `color-scheme`, text colour, the
Segoe UI / Open Sans 12px font and the role tokens, so the **same class**
draws the right variant: `.v-btn` is the measured light push button in
`.v-light` and the dark gloss button in `.v-dark`. Nesting works (a light
dialog inside a dark window gets light controls). Add `v-touch` for the
phone's 15px type.

Outside a themed ancestor, role-token controls have no colours: always put
them under `.v-light` or `.v-dark`. Popups (`Menu`, `Select`) inherit the
theme of where they render; pass `theme` to force one.

Fixed in both themes, as in the artboards: the wallpaper, the teal and blue
command strips, the phone's aurora app bar, the caption buttons, the LIVE
pill, the screen-share stage (black) and the photo stage's blue strip.

**Glass.** A dark window (`client` dark) is `.v-glass--dark`: the darker
glass of the dark artboards (smoky tint `rgb(16 26 36 / .5)`, the backdrop
blurred 17px, saturate 1.4, brightness .78, fainter rim and glare, a black
outer edge, the title light with a dark glow). Light windows keep the light
glass. The glass toolbar sits outside the client area, so the frame carries
the address field's colours (`--v-address-bg`, `-border`, `-fg`, `-icon`,
`-step`) and `--v-glass-focus`, light or dark with the glass.

## Tokens

Palette (`:root`), use directly for one-off surfaces:

- Type: `--v-font` (`'Segoe UI', 'Open Sans', Tahoma, …`), `--v-font-size` 12px, `--v-font-size-touch` 15px, `--v-instruction-size` 16px, `--v-instruction-color` #003399.
- Wallpaper / glass: `--v-wallpaper`, `--v-glass-bg`, `--v-glass-tint`, `--v-glass-tint-opacity`, `--v-glass-blur`, `--v-glass-border`, `--v-glass-shadow`, `--v-glass-radius`, `--v-glass-pad`, `--v-glass-title-h`, `--v-glass-inset-x` / `-y` (the clamp margins); the darker glass `--v-glass-dark-bg`, `-tint`, `-tint-opacity`, `-blur`, `-border`, `-shadow` (`.v-glass--dark` puts them in place of the light ones).
- Dark: `--v-dark-bg` #1b2229, `--v-dark-pane`, `--v-dark-pane-right`, `--v-dark-strip`, `--v-dark-composer`, `--v-dark-field-bg`, `--v-dark-line`, `--v-dark-line-soft`, `--v-dark-header`, `--v-dark-footer`, `--v-dark-footer-line`, `--v-dark-card`, `--v-dark-card-border`, `--v-dark-drawer`, `--v-dark-text`, `--v-dark-text-strong`, `--v-dark-text-muted`, `--v-dark-text-faint`, `--v-dark-text-time`, `--v-dark-placeholder`, `--v-dark-icon`, `--v-dark-icon-accent`, `--v-dark-link(-hover)`, `--v-dark-tile-border`, `--v-dark-pill` / `--v-dark-pill-icon` (voice bar status pill), selection `--v-dark-sel-bg` (#335a7e→#264766) / `--v-dark-sel-border` #5b93c6 / `--v-dark-sel-shadow`, hover `--v-dark-hover-bg` / `--v-dark-hover-border`.
- Gloss / segmented: `--v-gloss`, `--v-gloss-hover`, `--v-gloss-on`, `--v-gloss-blue`, `--v-gloss-border`, `--v-seg`, `--v-seg-hover`, `--v-seg-on` (red-orange), `--v-seg-amber`, `--v-seg-amber-hover`, and the light dock's `--v-seg-on-light` / `--v-seg-amber-light` (MobileLight).
- Light: `--v-light-bg`, `--v-light-face` #f0f0f0, `--v-light-face-line`, `--v-light-text`, `--v-light-text-secondary`, `--v-light-text-label`, `--v-light-link(-hover)`, `--v-light-group` #1e3287, `--v-light-group-line`, `--v-light-gbox-border`, `--v-light-panel`, `--v-light-nav`, `--v-light-nav-line`, `--v-light-info-bg` / `-border`.
- Shared: `--v-speaking` #3ba55d, `--v-speaking-ring`, `--v-speaking-in` (.25s ease-out), `--v-speaking-out` (.6s ease-in), `--v-danger`, `--v-danger-on-dark`, `--v-warn` / `--v-warn-on-dark` (amber: not end-to-end encrypted), `--v-check`, `--v-live*`, `--v-orb-on/off/away/busy`, `--v-menu-in`, `--v-drawer-ease`, `--v-drawer-time`.

Role tokens (set by `.v-light` / `.v-dark`; override locally if needed):
`--v-fg`, `--v-fg-muted`, `--v-link`, `--v-placeholder`, `--v-focus-outline`,
`--v-client-*`, `--v-btn-*` (incl. `--v-btn-min-w` 73px, `--v-btn-h` 21px light / 24px dark, `--v-btn-icon-size`),
`--v-field-*`, `--v-menu-*`, `--v-row-*`, `--v-group-*`, `--v-prog-*`, `--v-trk-*` (incl. `--v-trk-track-v` for a vertical track), `--v-chev-*`, `--v-expando-*`,
`--v-ctlbar-*` and `--v-roundbtn-*` (the photo viewer's control bar), `--v-popup-*` (a small popup panel),
`--v-cmdlink-*`, `--v-tab-*`, `--v-modal-scrim`, `--v-drawer-bg`, `--v-sheet-bg`, `--v-sheet-border`, `--v-drawer-box-shadow`, `--v-sheet-box-shadow`.

Screen surface roles (set by both classes; screens paint with these, never
with the `--v-light-*` / `--v-dark-*` palette, so one stylesheet draws both
themes). Light value / dark value:

| Token | What | Light | Dark |
|---|---|---|---|
| `--v-fg-strong` | names, headings in panes | #1e1e1e | #e6eef6 |
| `--v-fg-muted` | secondary text (role token above) | #4d4d4d | #9fb0c0 |
| `--v-fg-faint` | quiet text (counts, scopes, a locked channel) | #5a5a5a | #8a9aa8 |
| `--v-fg-time` | message times | #5a5a5a | #93a1ae |
| `--v-fg-label` | field labels, hints, `dt` | #5a5a5a | #9fb0c0 |
| `--v-fg-soft` | users in the channel tree | #1e1e1e | #cfd9e3 |
| `--v-fg-disabled` | disabled flat toolbar buttons | #6d6d6d | #8a9aa8 |
| `--v-fg-on-sel`, `--v-fg-on-sel-muted` | text on a selected row | #000, #4d4d4d | #fff, #dbe6f0 |
| `--v-instruction-fg` | main instruction (`.v-instruction`) | #003399 | #9fc4ff |
| `--v-pane-head` | a pane's title ("Channels", "Settings") | #1e395b | #e6eef6 |
| `--v-icon`, `--v-icon-accent`, `--v-icon-fill`, `--v-icon-sound` | glyph strokes, accents, glyph fills, the channel speaker | #33475b, #2a5f8f, #d6e8f8, #2a5f8f | #b8c7d6, #8fb3d4, #2c4a66, #7fb8f0 |
| `--v-line`, `--v-line-soft` | hard / soft separators | #dfdfdf | #0b1014, white 7% |
| `--v-pane`, `--v-pane-right`, `--v-pane-line`, `--v-pane-rule` | side panes, their edge, a rule inside | Vista nav blue, #c3d3e6 | #1d252c→#1a2128, #0b1014, #3a4652 |
| `--v-header-bg`, `--v-header-fg` | the chat header and its title | white→#eef3f8, #003399 | `--v-dark-header`, #e6eef6 |
| `--v-footer-bg`, `--v-footer-line`, `--v-footer-shadow` | the voice bar, the phone dock bar | #fbfbfb→#e4e8ec | `--v-dark-footer` |
| `--v-face`, `--v-face-shadow` | command areas, the composer | #f0f0f0 | #151b21 + a faint top rim |
| `--v-card`, `--v-card-border`, `--v-card-shadow` | cards (welcome, share, tiles) | white→#f1f6fc, #c5d5e8 | `--v-dark-card`, #34495c |
| `--v-panel`, `--v-panel-border` | advanced panels, group boxes | #fafbfc, #d5dfe5 | dark card, #34495c |
| `--v-well`, `--v-well-border` | list boxes, list views, trees | #fff, #828790 | #151b21, #3a4652 |
| `--v-lvhead-bg`, `-fg`, `-line`, `-sep`; `--v-lv-row-line`; `--v-lv-sel-bg`, `-border` | list view headers, row lines, selection | Vista list view | AdminDark |
| `--v-cmdstrip-bg`, `-border`; `--v-tbtn-hover-bg`, `-border`; `--v-sep-line`, `-hi` | a command strip over a list and its flat buttons | Admin | AdminDark |
| `--v-tile-border`, `--v-tile-shadow`, `--v-strip-tile-border` | avatar tiles | #fff | #2b3640 |
| `--v-pill-bg`, `-border`, `-shadow`, `-icon` | the voice bar's status pill, accent tags | pale blue | `--v-dark-pill` |
| `--v-kbd-*`, `--v-keycap-*` | key hints in menus, key caps | | |
| `--v-info-bg`, `-border`, `-fg` | information bars, notes | #ffffe1, #e0d690, #000 | #2b2615, #6b5a1e, #f3e3b5 |
| `--v-balloon-bg`, `-border`, `-fg` | toasts | white→#e4e5f0 | dark card |
| `--v-flyout-bg`, `-border`, `-shadow` | flyouts (share panel, local volume) | #eef4fb→#fff | #2b3843→#1b2229 |
| `--v-error-bg`, `-border` | an error box | #fdf0ef | red 12% |
| `--v-chk-*`, `--v-switch-*` | the phone's 24px check box, the dialog switch | | |
| `--v-chip-*`, `--v-tag-quiet-bg`, `--v-meter-*`, `--v-mark-halo` | chips and tags, admin meters, the mic meter's mark | | |
| `--v-strip-bg`, `--v-strip-line` | the phone's in-voice strip | card | #1d252c |
| `--v-pform-*`, `--v-plabel-fg`, `--v-plink-fg`, `--v-sheet-title`, `--v-kv-line`, `--v-grip` | the phone sign-in card and its sheet | MobileJoinLight | MobileJoin |
| `--v-scrim`, `--v-drawer-shadow`, `--v-drop-veil` | a pane's scrim and shadow, the file drop veil | 25% | 45–55% |
| `--v-overlay-bg`, `-border`, `-fg` | a label over a picture | white 85% | #0c1115 72% |
| `--v-pv-stage`, `-matte`, `-shadow`, `-edge` | the photo viewer's stage | ImageViewer | ImageViewerDark |
| `--v-code-bg`, `--v-code-border`, `--v-quote-line` | Markdown code and quotes | #f4f4f4 | #0f1418 |
| `--v-speaking`, `--v-speaking-ring`, `--v-speaking-glow` | speaking (green only) | #2e8b4a | #3ba55d |
| `--v-danger-fg`, `--v-warn-fg`, `--v-warn-edge`, `--v-ok-fg` | status text readable on the surface | #c42b1c, #8a5000, amber, green | #ff6a55, #f0b84a, amber, #8fd07a |

Contrast: every text colour above reaches 4.5:1 on the surfaces it is used
on (3:1 at 24px), muted, disabled, placeholder and link states included;
the LIVE pill, the blue gloss and the amber dock segment are dark enough
for their white text.

## CSS primitives

| Class | Markup / notes |
|---|---|
| `.v-wallpaper` (+`__streak--a/b`) | Use `<Wallpaper/>`. Fixed, z-index -1, already mounted in `main.tsx`. |
| `.v-glass` (+`--fill`, `--dark`, `__tint`, `__glare`, `__leak`, `__titlebar`, `__icon`, `__title`, `__toolbar`, `__client`) | Use `<GlassWindow>`. `--fill` = `position: fixed` with the clamp margins; `--dark` = the darker glass (GlassWindow adds it for a dark client). |
| `.v-ico` | A 16px task icon drawn in the light Vista palette (settings sections, admin strips): on a dark surface each of its colours takes the SettingsDark / AdminDark counterpart. |
| `.v-address` | Address/breadcrumb field on the glass toolbar: light on light glass, dark on dark (`--v-address-*`). |
| `.v-caps`, `.v-cap--min/max/close` | Use `<CaptionButtons>` (25 / 25 / 43 × 17, measured hover/pressed glows). |
| `.v-cmdbar`, `.v-cmd`, `.v-cmdbar__spacer` | Teal command bar (30px, blue→teal). `.v-cmd` items take `aria-pressed` / `aria-expanded` states. |
| `.v-cmdbar--blue`, `.v-cmdbar__text` | The blue strip (Windows Photo Gallery's: no teal wash, a dark rim); `__text` is quiet white text on any command bar (a count, a status). |
| `.v-ctlbar`, `.v-ctlbar__sep`, `.v-roundbtn`, `.v-playorb` | Glossy 64px control bar of 32px round icon buttons (icon in `currentColor` = `--v-roundbtn-icon`; `aria-pressed` / `aria-expanded` / `:disabled` states) around the 48px blue play orb (theme-neutral). The photo viewer's. |
| `.v-popup` | Small popup panel (border, gradient, shadow, upward entrance); position it in the screen's CSS. |
| `.v-btn` (+`--default`, `--icon`, `--touch`, `--blue`, `.is-on` / `aria-pressed`) | Push button. Light: 73×21, split 47%, `--default` cyan pulse. Dark: gloss. |
| `.v-cmdlink` (+`__title`, `__note`) | Light command link. |
| `.v-orbbtn` | Phone header round button. |
| `.v-dock` (+`--compact`), `.v-dock__item` (+`--amber`, `--narrow`, `aria-pressed`) | Use `<SegmentedDock>` / `<DockItem>`. |
| `.v-field` (+`--box`, `--touch`) | Text field; `<label class="v-field v-field--box"><input/>…icons</label>` for a field with icons. Dark: faint border at rest, blue on hover/focus. |
| `.v-check` (+`--top`) | `<label class="v-check"><input type=checkbox/>Text</label>`. |
| `.v-menu-anchor`, `.v-menu` (+`--down`, `--up`, `--end`, `--scroll`), `.v-menu__item`, `__gutter`, `__label`, `__hint`, `__sep` | Use `<Menu>` / `<Select>`. Highlight = `:focus` or `[data-active]`. |
| `.v-select` (+`--touch`), `.v-select__button`, `.v-select__caret` | Use `<Select>`. |
| `.v-row` (+`.is-selected`, `aria-selected`, `aria-current=true/page`) | Tree / list row: hover and selection. |
| `.v-group-head` | `<h2 class="v-group-head">Input</h2>`: blue label + fading rule. |
| `.v-instruction` | Light main instruction (#003399 16px). |
| `.v-gbox` | `<fieldset class="v-gbox"><legend>…`. |
| `.v-reveal` | Entrance for a panel shown in place (advanced settings, encryption details). |
| `.v-expando`, `.v-chev` (+`--lg`) | `<button class="v-expando" aria-expanded={open}><span class="v-chev" aria-hidden="true"/>Details</button>`; the chevron flips with `aria-expanded`. |
| `.v-progress` (+`--paused`, `--error`, `--indeterminate`, `--static`), `.v-progress__fill` | `<div class="v-progress" role="progressbar" aria-valuenow><div class="v-progress__fill" style={{width}}/></div>`. `--static` drops the glint (level meters). Indeterminate: fill without width. |
| `.v-busy` | Use `<BusyRing/>` (22px teal torus, 18 steps / 0.6s). |
| `.v-range` (+`--vertical`), `.v-ticks` | `<input type=range class="v-range">` + optional `<div class="v-ticks" aria-hidden/>`. `--vertical`: bottom = min, 22×140 (set the height), the thumb across the track. |
| `.v-tabs`, `.v-tab` (`aria-selected`), `.v-tabpanel` | Light tabs. |
| `.v-scrim`, `.v-drawer` (+`--left`, `--right`, `--flat`, `.is-open`), `.v-sheet` (+`.is-open`, `__grip`) | Absolute inside a positioned container. Closed drawers are `visibility: hidden` (out of the tab order). `--flat` keeps the pane's own width/background (window panes folding into drawers at narrow widths). |
| `.v-tile` | Avatar tile (32px, 2px border). |
| `.v-speak` (+`.is-speaking` / `data-speaking="true"`) | Speaking ring on a tile: green border + glow, .25s in, .6s out. Override the glow with `--v-speak-ring` (your own 52px tile uses `0 0 10px rgb(59 165 93 / .85)`). Green means speaking only. |
| `.v-live`, `.v-live-corner` (+`--lg`) | Use `<LiveBadge>`. |
| `.v-orb` (+`--on`, `--away`, `--busy`, `--voice` + `.is-speaking`) | Status dots; `--voice` fades grey→green with the speaking timing. |
| `.v-wmpbar` (+`__rig`, `__pill`, `__sep`), `.v-wmpglyph`, `.v-wmptrans` (+`__caps`), `.v-wmplobe` (+`--prev`, `--next`), `.v-wmporb` (+`__ball`) | The photo viewer's media transport bar (ImageViewer / ImageViewerDark, after Windows Media Player 11), one geometry with two skins: black glass and white glyphs by default (and in `.v-dark`), silver-blue glass and dark-slate glyphs on a white emboss in `.v-light`: a 75px bar (+1px border), a centred 607px rig (`__rig`, the screen places the buttons in it), the long pill, chrome-less embossed glyph buttons (their SVG paints `.s` strokes, `.g` fills, `.e` edges), separators, the glass capsule whose lobes are Previous / Next (one arrow each), and the blue play orb over it. Render `<WmpDefs/>` once per page inside a bar (the gradients of both skins and the Copy glyph's mask `v-wmp-copy-cut`); `WmpLobeGlyph`, `WmpPlayGlyph` draw the lobe and orb glyphs. Crisp: no blur filters, only glows. |
| `.v-sr-only` | Visually hidden text. |

Reduced motion: every `v-*` animation and transition stops under
`prefers-reduced-motion: reduce` and under the Appearance setting
(`data-reduce-motion` on `<html>`); state changes still show. The glass leak
clears itself in both cases.

## React primitives

- `<Wallpaper contained?/>`: already rendered in `main.tsx`; `contained` for a positioned box.
- `<GlassWindow title titleId? icon? captions? onMinimize? onMaximize? onClose? captionLabels? toolbar? client?="light|dark" clientClassName? clientRef? fill? leak? tint? ref? …sectionAttrs>children</GlassWindow>`: `client` defaults to the app's theme (`useTheme()`).
  renders `<section class="v-glass">` with tint/glare/leak layers, title bar, optional `toolbar` row and the client area (children). Labelled by its title unless you pass `aria-label(ledby)`; pass `role="dialog"` etc. as usual. Captions without a handler are drawn but `aria-hidden` (decorative). Dialogs: `captions={['close']} onClose=…`.
- `<CaptionButtons kinds? onMinimize? onMaximize? onClose? labels?/>`: the caption group alone.
- `<Menu trigger={(p) => <button className="v-cmd" {...p}>Server</button>} items label? theme? placement="down|up|auto" align="start|end" className? anchorClassName?/>`:
  `items` are `{ label, hint?, icon?, disabled?, onSelect }`, `{ kind: 'checkbox', label, hint?, checked, onChange }`, `{ kind: 'radio', label, checked, onSelect }`, `{ kind: 'separator' }`. Spread the trigger props onto a real `<button>`. Plain items close the menu and return focus to the button; checkbox/radio items keep it open (`closeOnSelect: true` to close). Keyboard: Enter/Space/↓ open on the first item, ↑ on the last; arrows wrap; Home/End; type-ahead; Escape closes to the button (and does not bubble to a dialog); Tab closes and moves on; outside press closes. Disabled items are focusable, not activatable.
- `<Select value options onChange id? labelledBy? aria-label? aria-describedby? theme? placement="auto|down|up" disabled? touch? placeholder? className? style?/>`:
  a select-only combobox (`role="combobox"` button + `role="listbox"`), focus stays on the button with `aria-activedescendant`. Options `{ value, label, hint?, disabled? }`. Label it: `<label id="x-l" htmlFor="x">Input device:</label><Select id="x" labelledBy="x-l" …/>`. Width: set it on `className`/`style` (the wrapper). Keys: arrows/Enter/Space/Home/End/letter open; arrows (no wrap, skip disabled), Home/End, PageUp/Down move; Enter/Space/Alt+↑ choose; Tab chooses and moves on; Escape closes without choosing (does not bubble).
- `<SegmentedDock label compact?>` + `<DockItem icon label pressed? tone="default|amber" narrow? …buttonAttrs/>`: large = icon over label (phone dock), compact = icon-only 28px group (label becomes `aria-label` + `title`). `pressed` sets `aria-pressed` and the red-orange "on" look (mute/deafen).
- `<LiveBadge variant="pill|corner" label? decorative? large?/>`: pill is `role="img" aria-label="Sharing screen"`; corner is `aria-hidden` by default (put it inside a `.v-tile`).
- `<BusyRing label?/>`: with `label` it is a `role="status"`; otherwise decorative.
- `useGlassLeak(frameRef, clientRef, leakRef, { enabled?, intervalMs? = 1200 })`: GlassWindow already uses it. Scans at most 2000 elements per tick in idle time, skips when `document.hidden`, clears under reduced motion, cleans up on unmount. Content scrolled out of the client area does not leak.
- `<AppLogo size flat?/>` from `AppLogo.tsx`: the app logo as in `design/icons/art.mjs` (`flat` for 32px and less); `AppIcon` is its 16px title bar form.
- `Caret`, `CheckMark` from `icons.tsx` for dropdown carets and menu checks.

## Auto-enhance settings (`web/src/settings/autoEnhance.ts`)

No new stored fields and no schema bump (still v8): the two switches are
names for the automatic modes the engine already has, so any stored settings
keep their meaning.

| UI | Setting | What it does while on |
|---|---|---|
| Auto-enhance **input** | `audioAuto` | RNNoise; the engine's own gain, open threshold and release from the live mic; echo cancellation on; browser AGC off (`captureFromSettings`, `gateFromSettings`, `microphoneOptions`). |
| Auto-enhance **output** | `outputAuto` | Per-voice RNNoise + loudness levelling (`audio/outputAuto.ts`) **and** the default jitter buffer 40–300 ms (`playoutFromSettings`, new in this phase: the stored jitter range now applies only while it is off). |

Helpers: `autoEnhanceOf(s)` → `{ input, output }`; `autoEnhancePatch(side, on)`
→ the settings patch (apply with `setSetting(AUTO_ENHANCE_KEY[side], on)`);
`INPUT_MANUAL_KEYS` (`inputGainDb`, `noiseSuppression`, `echoCancellation`,
`autoGain`, `openThresholdDb`, `releaseAfterMs`) and `OUTPUT_MANUAL_KEYS`
(`jitterMinMs`, `jitterMaxMs`) are what each side overrides: show those
controls only while that side is off. Device pickers, mic mode, push-to-talk
key and positional audio always apply and are always shown (positional audio
sits in the mock's output advanced panel, but auto-enhance does not override
it; keep it visible).

## Conventions for screen work

- **Where CSS goes:** one stylesheet per screen area next to its components
  (e.g. `src/components/conversation.css`, `settings.css`, `join.css`,
  `dialogs/dialogs.css`), imported from that area's entry component or from
  `main.tsx` after `vista/index.css`. Prefix screen classes by area
  (`conv-`, `set-`, `join-`, `dlg-`), never `v-` (reserved for this folder).
  Shared things go here, with the lab updated.
- **Use tokens, not literals**, for colours and gradients that exist here;
  add a token here when two screens need the same new value.
- **Deleting old CSS:** when you port an area, delete its sections from
  `src/styles.css` (or `dialogs.css`) in the same commit; `grep` each old
  class name across `src/`, `*.mjs` and `integration/` first and fix the e2e
  selectors that used it. Leave the generic blocks (the `:root` tokens,
  resets, `#root` zoom, reduce-motion, `.sr-only`) until the last screen is
  ported; whoever removes the last user of a token removes the token.
- **Dark vs light:** every screen follows the app's theme (`useTheme()`,
  GlassWindow's default); write screen CSS with the role tokens only, never
  `.v-light`/`.v-dark` overrides unless a value has no role (then one scoped
  rule, as `.v-light .phone-composer__send`). Before themes:
  conversation window + phone = `v-dark`; Join, Settings,
  every dialog = `v-light` inside a `GlassWindow`. The glass frame itself is
  theme-neutral.
- **Desktop window:** `<GlassWindow fill>` (the theme's client); below 640px wide
  the phone layout replaces it (no glass, `v-dark v-touch`).
- **No inline `<style>` and no CDN:** the server's CSP is `style-src 'self'`
  (React `style={…}` props are fine; they go through the CSSOM).
- **Focus:** `v-*` controls bring their own Vista focus outline (1px dotted);
  the old global `:focus-visible` box-shadow ring still applies to anything
  without one.
- **Motion:** new animations must be covered by the reduce-motion block (any
  `v-*` class is automatically; screen classes need their own rule).
- **Checks:** `npm run typecheck`, `npm test`, `make vista-lab` if you touch
  this folder, plus your area's browser suites.
