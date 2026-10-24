# Mumble Neo

> Category: Productivity & SaaS
> Browser client for the Mumble voice protocol. Discord-idiom dark chrome, built
> around one rule: **who is speaking right now must be the loudest thing on screen.**

## 1. Visual Theme & Atmosphere

Mumble Neo's premise is that the client's whole job is to make a distributed voice
conversation legible at a glance. So the surface is deliberately quiet: a seven-step
near-black ladder does all the structural work, and colour is withheld until it
carries meaning.

The ladder runs `#0b0d12` (deepest chrome) → `#16181f` (channel rail) → `#1c1f27` →
`#21242d` (chat surface) → `#2b2f39` → `#31353f` (hover) → `#383d49` (active/selected).
Columns are separated by `rgb(0 0 0 / 0.3)` lines rather than shadows; internal
dividers and hover rows use `rgb(255 255 255 / 0.04–0.08)`. Two distinct border
treatments is a deliberate convention: **dark = structural separation, light = an
event happening inside a surface.**

There is exactly one saturated accent, `#5865f2`, and it is spent. It marks the
primary button, a focused input, the selected row, and "this is you". Nothing
decorative.

Then there is green, `#3ba55d`, which is **not** a success colour in this product.
It means *speaking*. It appears on exactly one thing — the ring around an avatar —
so that a peripheral glance at any part of the window answers "who's talking".
It is also the only animated element (120ms), because in a voice UI the ring is
the fastest signal available and hesitation reads as packet loss.

Red `#ed4245` is reserved for the user's own silenced states and destructive
actions. Amber `#faa61a` appears on quality warnings (RTT, ICE state) and nothing
else.

## 2. Color Palette & Roles

### Surfaces
| Token | Value | Role |
| --- | --- | --- |
| `--bg` | `#0b0d12` | App shell canvas, deepest chrome |
| `--surface` | `#21242d` | Chat surface, main column |
| `--surface-warm` | `#16181f` | Channel rail |
| (raised) | `#2b2f39` | Inputs, cards, dropdowns |
| (hover) | `#31353f` | Row hover |
| (active) | `#383d49` | Selected channel, latched control |

### Foreground
| Token | Value | Role |
| --- | --- | --- |
| `--fg` | `#e6e8ee` | Body text, author names |
| `--muted` | `#9aa1b1` | Timestamps, channel names, secondary |
| `--meta` | `#6b7280` | Uppercase section labels, hints |

### Accent
- **Accent** `#5865f2` — primary CTA, focus border, selected row, "you"
- **Accent hover** `#4752c4`, **accent active** `#3f49ad`

### Semantic
- **Speaking** `#3ba55d` — avatar ring **only**. Never a confirmation, and never a
  LIVE badge: a screen share is the accent.
- **Warn** `#faa61a` — RTT / connection quality
- **Danger** `#ed4245` — muted, deafened, destructive, error banner tint

### Identicon palette
Avatars derive a colour deterministically from the session id, so a given
user is always the same colour. Twelve swatches, chosen to sit together without
vibrance competition: `#5865f2 #3ba55d #faa61a #ed4245 #eb459e #9b59b6 #1abc9c
#e67e22 #3498db #f1c40f #16a085 #c0392b`. Initials-on-colour is the fallback:
a user who uploaded an avatar gets that image (a blob fetched by hash), and the
initials stay in place until it loads or if it fails.

## 3. Typography

One family: `Inter`, falling back through `Segoe UI`, `system-ui`, `-apple-system`.
Base **15px / 1.5**. Hierarchy comes from weight and colour, not from size —
there is only one large size in the product (22px, the join headline).

| Role | Size | Weight | Colour |
| --- | --- | --- | --- |
| Page / join headline | 22px | 700 | `--fg` |
| Channel hash in header | 18px | 600 | `--fg` |
| Author name | 15px | 600 | `--fg` |
| Chat body | 15px | 400 | `--fg` |
| Secondary / tile names | 14px | 400–500 | `--fg` |
| Badges, system lines, segmented | 13px | 400–500 | `--muted` |
| Timestamps, addresses | 12px | 400 | `--muted` |
| Section labels | 11px | 700, `0.04em`, uppercase | `--meta` |

Section labels are a repeated pattern: `16px 8px 4px` padding, 11px, weight 700,
uppercase, `--meta`. They structure both the channel tree and the member list.

## 4. Components

### Channel row
`display:flex; gap:6px; padding:7px 8px; border-radius:4px`, `--muted` at rest,
transitioning `background-color` + `color` over 90ms. Hover lifts to
`rgb(255 255 255 / 0.04)` and `--fg`. Current channel: `--bg-active` background,
`#fff` text. A disclosure chevron (`▾` / `▸`) sits left of the `#`; occupancy count
sits right in 12px `--meta`.

### Member row
Same row grammar as a channel row, with a 32px avatar and a `REC` tag where the
server flags recording. Talkers sort to the top.

### Avatar
32px circle (40px when `is-large`), `--text` bold initials at 13px (16px large).
Speaking ring: `inset: -4px`, `2px solid --success`, 120ms opacity transition.
Mute badge: 18px circle at `right/bottom: -4px`, `2px solid --bg` border so it
cuts cleanly out of the ring.

### Icon control
34×34, `--radius`, centred glyph. Two latched states:
`is-on` → `--bg-active` (Auto, for example) and
`is-on-danger` / `is-danger:hover` → `--danger` with white glyph (mic, headphones).
The voice bar carries exactly four: Auto (automatic audio), mic, headphones, power.

A control that cannot act right now (Share screen without the permission, share
audio on a capture without audio) stays focusable with `aria-disabled`, dims to
45%, and says why in its tooltip: a disabled `<button>` would be skipped by the
keyboard and explain nothing.

### Screen share controls
Beside REC in the voice bar: the Share screen button (latched while sharing).
Starting opens the share panel above it (`--bg-deepest`, `--radius`,
`--shadow`): the **share mode** as a two-segment control — *High quality*
(sharpest text, up to 5 fps) and *Fast* (smooth, steady 30 fps; the default)
— with the chosen mode's one-line hint under it, the Share audio checkbox,
then Cancel and *Choose screen…*. The segments fill the panel's width; the
track is `--bg-raised` with the checked segment latched to `--bg-active`,
real radios in a `fieldset` with a visually-hidden legend. Both choices are
remembered. While live, two more controls follow the Share button: share
audio (latched while sent) and the mode as a text control (`HQ` / `Fast`, the
`Auto` treatment, latched while its panel is open) that opens the same
segmented control with *Done*; switching restarts the share and viewers keep
watching. Below 400px the voice bar has room for one of the two: the mode
control stays and the share audio switch moves into its panel. Your own LIVE
tag's tooltip names the rate (`at 5 fps (high quality)`), as do the others'.

### LIVE badge (screen share)
10px bold uppercase `LIVE` on a 16px-tall, 4px-radius pill, after the name in
the member row and the tree row. It is **accent, never green**: green is
speaking. Where the share can be watched (sharer in your channel, the browser
decodes VP9) it is a filled `--accent` button with a screen glyph, and clicking
it opens the viewer (`aria-pressed` while watching, which latches it to
`--bg-active` with an accent outline). Where it cannot, it is a neutral
`--meta` outline with the reason in its tooltip; your own share is outlined in
the accent.

### Screen viewer
The watched share sits above the chat in the main column, in a split the user
drags (or moves with the arrow keys: the bar is a `role="separator"`), 20–85% of
the column. A 44px `--bg-sidebar` bar carries the LIVE pill, "Name's screen",
the coded size, then the share's own audio — a mute control and a 0–200% slider,
separate from the person's voice volume — then full screen and stop. The picture
is letterboxed on `--bg`, never cropped. A Fast share is drawn on its own
timestamps behind a playout delay of at most ~100 ms, so its motion stays
smooth when the network bunches frames; a High quality share is drawn as each
frame arrives. Diagnostics mode lays the pipeline stats
(fps, bitrate, dropped, size, keyframes) on the picture in the diagnostics
banner's monospace. Below 560px the audio controls take a row of their own.

### Update notice
The web client's auto-update (`web/src/update/`) speaks through the banner the
connection banner uses, never a modal: the call and the form keep working under
it. Accent tint `rgb(88 101 242 / 0.14)`, text `#c9cdfb`, an `--accent` dot —
not green, which is speaking only. In the shell it is one of `.app-notices`;
over the join form it floats centred at the top (`is-floating`: `--bg-raised`,
`--radius-lg`, `--shadow`, at most 560px). Three states: **Updating…** (a
reload is under way), **Update ready** with *Reload now* (in a call, waiting for
a quiet moment), and **A new version is available** with *Reload* and a warn
dot (a reload did not bring the new client). After an update the page says
"Updated to the latest version." in an ordinary success toast.

### Header
48px, `font-weight:600`, `padding: 0 16px`, `border-bottom:1px solid
rgb(0 0 0 / 0.3)` plus `--shadow-sm`. Used verbatim by the rail header, the main
channel header, and — in the settings page — every section header.

### Composer
Single rounded `--radius` box on `--bg-raised`, border `rgb(0 0 0 / 0.3)`, focus
switches the border to `--accent`. One `<input>`. There is no rich text, no
attachment, no reaction, and no edit or delete affordance — the prototype should
not invent one.

### Message row
Grid `40px 1fr`, gap `12px`. Consecutive messages from one author within 5 minutes
group (`is-grouped`): the avatar is dropped and the block tightens. Meta line is
author (600) + time (12px `--muted`) + a `→ #channel` marker for non-channel scope
(`channel` / `tree` / `direct` / `system`). System lines render at 13px `--meta`.

## 5. Layout

Three columns, then a full-width voice bar pinned to the bottom:

```
┌────────────┬───────────────────────────────┬────────────┐
│ Channel    │ header 48px (# channel)       │ Members    │
│ rail 240px ├───────────────────────────────┤ 232px      │
│            │ Chat (scroll) + composer      │            │
├────────────┴───────────────────────────────┴────────────┤
│ User tile 54px — identity · Auto · mic · headphones · ⏻│
└─────────────────────────────────────────────────────────┘
```

The shell is `grid-template-rows: 1fr auto`. An error banner sits above the user
tile when present (13px, danger tint `rgb(237 66 69 / 0.14)`, text `#ffb3b4`).

The app grid's column is pinned to `minmax(0, 1fr)`. Left as the implicit `auto`
it sizes to the widest row's max-content, so a single long unbroken string
stretches the whole shell past the viewport, and `body { overflow: hidden }` then
crops it with no way to reach the edge. Same reason the conversation workspace is
`position: relative`: it is the containing block for the off-canvas drawers.

### Responsive tiers

Three tiers, not one. The roster is the first thing worth losing and the last
worth losing, so it goes at the wider breakpoint; the rail carries navigation and
survives longest.

| Width | Change |
| --- | --- |
| ≤ 1100px | Member list leaves the grid and becomes an off-canvas drawer from the right, opened by a header toggle. Its grid column goes with it — otherwise 232px of empty track sits on the right. |
| ≤ 900px | Rail narrows 240 → 200px. |
| ≤ 860px | Rail becomes an off-canvas drawer from the left. The workspace is one column. |
| ≤ 560px | Chat padding 16 → 12, message grid `40px 1fr` → `32px 1fr`, channel topic and header occupancy hidden, and the voice-bar status line drops the word "connected" and keeps the RTT so it cannot ellipsize. |

Two rules the tiers need, because getting either wrong produces a phone with a
phantom horizontal scrollbar:

- A drawer translated past the viewport edge still extends the document's scroll
  width. The workspace clips it with `overflow-x: clip` — not `hidden`, which
  would create a scroll container where there should be none.
- Below 860px every tappable target is **44px**: voice-bar controls, header
  toggles, channel rows, roster rows. The voice bar is 54px tall so the controls
  still fit. The toggle pill stays 24px and grows its hit area with
  `::before { inset: -10px 0 }`.

An off-canvas panel is `inert` while closed. It is not enough to move it off
screen: a keyboard user must not be able to tab into a panel they cannot see.

Drawer behaviour: Escape closes; tapping the scrim closes; picking a channel
closes the rail, because navigating should not leave the drawer covering the
conversation it just switched to; and a drawer left open across a resize is
closed, because the layout it was covering no longer needs it.

## 6. Settings

Settings is a **full-surface page**: the channel rail and the member roster are
both absent, and what replaces the left column is a table of contents for the
settings sections themselves. It reuses the rail's surface, its 48px header with
the seam, and channel-row metrics, so the left edge of the page still reads as the
same product — just with section names instead of channel names.

This is the one place the app stops being about a channel, so the shell underneath
stays: the voice bar is present, because connection state and mic controls are not
channel context.

The body is a vertical stack of section cards on the shell background, matching
the product's column grammar rather than inventing a modal. Each card:
`--bg-sidebar`, `--radius-lg`, 20px padding, title at `--text-lg` / 600 with a
one-line `--muted` description, then rows of `--text-base` label + control
separated by `rgb(255 255 255 / 0.06)`.

Two layout rules this page needs that the conversation view does not:

- The workspace row is `minmax(0, 1fr)`. Implicit `auto` grows to the full height
  of the settings column, `.main` then stretches past the shell, and
  `.settings-scroll` never overflows — so `body { overflow: hidden }` cuts the
  bottom off with no way to reach it.
- The page header is padded to `max(24px, calc((100% - 672px) / 2))` rather than
  16px. With no rail and no roster the page is one centred column, and a
  16px-padded title would sit ~600px left of its own cards at 1920px. Padding
  rather than width, so the header's bottom border still spans the shell.

Below 860px the table of contents becomes a horizontal strip under the header and
scrolls sideways inside its own box. Five sections are not worth a drawer and a
scrim. Below 560px the settings header is hidden outright: the strip above already
says where you are, and the disclosure card repeats where state lives.

Control vocabulary, reusing existing grammar only:
- **Toggle** — pill track `--bg-raised`, knob `--fg`; on state `--accent`. A button
  with `role="switch"`, not a checkbox, matching the latched `.control` pattern in
  the voice bar. The pill stays 24px tall; the hit area grows to 44px below 560px.
- **Select** — `--bg-raised`, `--radius`, `--border`, same focus treatment as the
  composer.
- **Text input** — the join screen's existing field treatment.
- **Segmented** — for a small set of mutually exclusive modes. Real radios inside
  a `fieldset`, visually a track of `--bg-raised` with the checked segment latched
  to `--bg-active`, so keyboard, focus and form semantics come free.
- **Slider** — `--accent` track fill. The fill is driven by a `--fill` custom
  property set from the value, never a hardcoded percentage: a constant in the
  gradient lies about every slider that is not sitting at it.
- **Level meter** — the only direct-manipulation control. The threshold marker is
  the thing you grab; the row beneath it is the same value as a `role="slider"`,
  and both write the same setting.

Rows stack below 560px. A two-column row at phone width would either clip the
field or squeeze the hint into a ribbon.

Sections, ordered by how often they are touched:
1. **Profile** — display name, default server, remember password.
2. **Voice** — mic activation mode, input device, automatic audio (on by
   default), input level, push-to-talk key. A collapsed **Advanced** holds the
   manual knobs, which apply only with automatic audio off: input gain, noise
   suppression (RNNoise / DeepFilter / browser / off), echo cancellation,
   browser AGC, open threshold, release-after. Playback has output device,
   automatic playback (on by default: RNNoise on each remote voice, then every
   voice brought to the same speech level), positional audio, and keeps its
   jitter bounds under its own Advanced.
3. **Text & chat** — send on Enter vs Ctrl+Enter, notification sound, mention
   highlight, message grouping.
4. **Appearance** — text scale, reduce motion, always show member list.
5. **Connection** — transport and codec (read-only, read from the session), the
   diagnostics panel, forget saved passwords, reset to defaults.

### The disclosure, and why it is not chrome

The page states that settings live in this browser only. That is not decoration:
the server stores no preferences (registration binds a name to a key, nothing
more), and a settings page that implied otherwise would be lying about where
state went when someone cleared their browser data.

Persistence is one namespaced `localStorage` key with a schema version. A payload
whose version does not match is discarded wholesale; every individual field is
coerced on load, so a hand-edited or half-written value falls back to its default
rather than propagating `undefined` into the audio path, where it would fail much
later and much less clearly. Server passwords live under a **separate key** so that
clearing preferences does not silently keep a password around.

The read-only connection fields (transport, codec) are read from the live
session and deliberately **not** stored. A stored copy could contradict what the
session actually negotiated — WebTransport datagrams, or the voice stream
fallback when datagrams are unavailable — and that mismatch would be silent.

Transport reads **QUIC** or **Relay (TCP)**. The relay is the WebSocket
fallback the client takes when UDP cannot reach the server; it works, but voice
then rides TCP, so the voice bar treats it as a quality warning like the stream
fallback: an amber dot and `connected · relay · 18 ms` (the ≤ 560px tier drops
"connected" and keeps `relay · 18 ms`). The tooltip and the Transport row's
hint say why. QUIC adds nothing to the line: the normal path needs no label.

### Rows that are explanations, not controls

A control that cannot work is worse than no control: it invites a bug report that
cannot be reproduced. Settings the client cannot change ship as read-only rows
with a tag (`fixed`) and a hint that says why, not as disabled inputs.

Whisper was once in this category: the old WebRTC gateway mixed everyone into a
few opaque audio slots the browser could not attribute to a speaker. The QUIC
rewrite removed that limit. Every voice datagram names its sender's session, the
client decodes each speaker separately and plays them through their own
playback worklet and gain node (which is what makes per-user volume, local mute
and priority ducking work), and whisper / shout targets are an ordinary editable
setting under Voice.

### Green is still off limits here

The level meter reports the gate's state, and it is **not** speaking. Its fill is
grey and only brightens to `--text` when the gate is actually open, and the
clipping warning uses `--warning`, which is a quality warning. This is the one
place where the obvious design — a green bar that grows with your voice — is
exactly the wrong design, because it would put "speaking" on the meter
permanently, whether or not the microphone is open.

## 7. Motion

Two durations only. 90ms `ease` for hover and latched states. 120ms `ease` for the
speaking ring. There is no page transition, no entrance animation, no skeleton
shimmer — the app's stated intent is that the roster stays calm and the ring stays
fast. A prototype that animates anything else is misreading the product.

## 8. Accessibility Baseline

- Body text `--fg` on `--surface` clears WCAG AA comfortably; `--muted` is the
  floor for anything that must stay readable, and `--meta` is for non-essential
  labels only.
- Every state that is carried by colour alone is also carried by shape or text:
  speaking is a ring (shape) plus a green; muted is a crossed-glyph badge plus red;
  the current channel is a background plus `aria-current`.
- Focus is `--focus-ring` (3px accent at 30%), never removed.
- Icon-only controls carry `aria-label`; the power control is `aria-label` +
  visible text.
- `prefers-reduced-motion: reduce` drops both transitions to 0ms. The speaking ring
  still appears — it just stops fading. The app also honours this through the
  Appearance section, which sets the attribute on `<html>` so the same rule
  applies regardless of the OS setting.

### Drawers

An off-canvas panel that is merely translated off screen is still reachable by
keyboard. Off-canvas panels are `inert` while closed, which removes them from the
tab order and the accessibility tree — the visual hiding is not the part that
matters.

- The scrim is `aria-hidden`; it is a tap target, not content.
- Toggles carry `aria-expanded` and `aria-controls` pointing at the panel they
  own.
- The level meter's track is a `role="slider"` with `aria-valuenow`,
  `aria-valuemin`, `aria-valuemax` and `aria-valuetext`, and responds to arrow
  keys. Pointer dragging is not sufficient.
- The segmented control is real radios in a `fieldset` with a visually-hidden
  `legend`, so it is announced as a group with a name.
- The settings page's ToC marks the current section with `aria-current`.

### Settings specifically

- Switches are `role="switch"` with `aria-checked`, so a screen reader announces
  on/off rather than checked/unchecked.
- Section headings are real `<h2>` in document order, so heading navigation works
  even though the ToC is buttons.
- `Transport` and `Codec` are plain text, not disabled inputs. They are not
  editable and a disabled control invites the question "why can't I change this?"
  which the adjacent hint already answers.