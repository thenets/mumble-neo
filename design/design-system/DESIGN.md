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
- **Speaking** `#3ba55d` — avatar ring **only**. Never a confirmation.
- **Warn** `#faa61a` — RTT / connection quality
- **Danger** `#ed4245` — muted, deafened, destructive, error banner tint

### Identicon palette
Avatars derive a colour deterministically from the Mumble session id, so a given
user is always the same colour. Twelve swatches, chosen to sit together without
vibrance competition: `#5865f2 #3ba55d #faa61a #ed4245 #eb459e #9b59b6 #1abc9c
#e67e22 #3498db #f1c40f #16a085 #c0392b`. The gateway does not relay uploads, so
initials-on-colour is the whole avatar system — no image loading states.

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
`is-on` → `--bg-active` (AGC, for example) and
`is-on-danger` / `is-danger:hover` → `--danger` with white glyph (mic, headphones).
The voice bar carries exactly four: AGC, mic, headphones, power.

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
│ User tile 54px — identity · AGC · mic · headphones · ⏻ │
└─────────────────────────────────────────────────────────┘
```

The shell is `grid-template-rows: 1fr auto`. An error banner sits above the user
tile when present (13px, danger tint `rgb(237 66 69 / 0.14)`, text `#ffb3b4`).

**Single breakpoint at 900px:** rail shrinks to 200px, member list hides. There is
no mobile layout and no hamburger — prototypes should not add one.

## 6. Settings (new surface)

A settings page is a vertical stack of section cards on the shell background,
matching this product's existing column grammar rather than inventing a modal.

Each card: `--surface` background, `--radius-lg`, `--radius-lg` corner, 20px
padding, section title at `--text-lg` / 600 with a one-line `--muted` description,
then rows of `--text-base` label + control, separated by `--border-soft`.

Control vocabulary, reusing existing grammar only:
- **Toggle** — pill track `--bg-raised`, knob `--fg`; on state `--accent`. Built as a
  button with `role="switch"`, not a checkbox, matching the latched `.control`
  pattern in the voice bar.
- **Select** — `--bg-raised`, `--radius`, `--border`, same focus treatment as the
  composer.
- **Text input** — the join screen's existing field treatment.
- **Slider** — for mic sensitivity / text size, `--accent` track fill.

Sections, ordered by how often they are touched:
1. **Profile** — display name, default server (both currently transient and lost
   on reload; there is no `localStorage` anywhere in the app today)
2. **Voice** — input device, output device, push-to-talk key, mic sensitivity,
   AGC default (currently a `useState(true)` that resets every reload)
3. **Text chat** — font size, send on Enter vs Ctrl+Enter, notification sound,
   mention highlight
4. **Appearance** — text scale, reduce motion, compact message groups
5. **Connection** — transport readout (webrtc), audio slots (4, must match
   `AUDIO_SLOTS`), WebRTC statistics, clear cached servers

Settings are a **greenfield area**: no settings UI, no persisted preferences, and
no `localStorage` exists in `web/src` today. Every control above is new. The
settings page must therefore also read as an invitation to build — so include an
explicit "these changes are local to this browser" affordance, and mark the
server-owned fields (`transport`, `slots`) as read-only with a note explaining
they come from the gateway's CLI flags, not the client.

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
  still appears — it just stops fading.