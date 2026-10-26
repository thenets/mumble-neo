// Small SVG glyphs the Vista primitives draw. All decorative (aria-hidden):
// the control around them carries the accessible name.

import { useId } from 'react'

/** The app's 16px orb (a microphone on a glossy blue ball), for title bars. */
export function AppIcon({ size = 16 }: { size?: number }) {
  const id = useId()
  return (
    <svg className="v-glass__icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <defs>
        <radialGradient id={id} cx="35%" cy="30%" r="75%">
          <stop offset="0" stopColor="#e8fbff" />
          <stop offset=".45" stopColor="#3fa9e8" />
          <stop offset="1" stopColor="#0b4f8c" />
        </radialGradient>
      </defs>
      <circle cx="8" cy="8" r="7.5" fill={`url(#${id})`} stroke="#06325a" strokeWidth=".8" />
      <path
        d="M8 4.2a1.4 1.4 0 0 0-1.4 1.4v2.6a1.4 1.4 0 0 0 2.8 0V5.6A1.4 1.4 0 0 0 8 4.2zM5.4 7.8a2.6 2.6 0 0 0 5.2 0M8 10.4v1.6"
        fill="none"
        stroke="#fff"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** The small down-pointing caret of dropdowns and menu buttons (8×8, currentColor). */
export function Caret({ className }: { className?: string }) {
  return (
    <svg className={className} width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
      <path d="M1 2.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/** The check mark in a menu's gutter (currentColor: --v-menu-check). */
export function CheckMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2 6.5l2.5 2.5L10 3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The dot of a checked menuitemradio. */
export function RadioDot() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="2.6" fill="currentColor" />
    </svg>
  )
}

/** The monitor glyph of the LIVE badge (white). */
export function ScreenGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="9" rx="1" />
      <path d="M5.5 14h5M8 11.5V14" />
    </svg>
  )
}

/** Caption button glyphs: white-to-grey fill with a dark outline, pixel-snapped. */
export function CaptionGlyph({ kind, gradient }: { kind: 'min' | 'max' | 'close'; gradient: string }) {
  const paint = { fill: `url(#${gradient})`, stroke: '#535666', strokeWidth: 2, paintOrder: 'stroke' } as const
  if (kind === 'min') {
    return (
      <svg width="12" height="10" viewBox="0 0 12 10" aria-hidden="true">
        <rect x="1" y="6" width="10" height="3" {...paint} />
      </svg>
    )
  }
  if (kind === 'max') {
    return (
      <svg width="12" height="10" viewBox="0 0 12 10" aria-hidden="true">
        <path d="M1 1H11V9H1Z M3 3V7H9V3Z" fillRule="evenodd" {...paint} />
      </svg>
    )
  }
  return (
    <svg width="11" height="10" viewBox="0 0 11 10" aria-hidden="true">
      <path d="M1 1H4V2H5V3H6V2H7V1H10V2H9V3H8V4H7V6H8V7H9V8H10V9H7V8H6V7H5V8H4V9H1V8H2V7H3V6H4V4H3V3H2V2H1Z" {...paint} />
    </svg>
  )
}

/** The gradient the caption glyphs are filled with; render once per caption group. */
export function CaptionGradient({ id }: { id: string }) {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" />
          <stop offset=".45" stopColor="#f0f0f0" />
          <stop offset=".7" stopColor="#e3e3e3" />
          <stop offset="1" stopColor="#dadada" />
        </linearGradient>
      </defs>
    </svg>
  )
}

/**
 * The media transport bar's gradients (.v-wmplobe and .v-wmporb glyphs, both
 * skins) and the Copy glyph's mask: render once inside the .v-wmpbar.
 * Coordinates are the WMP bar's own.
 */
export function WmpDefs() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="v-wmp-lobe-dark" gradientUnits="userSpaceOnUse" x1="0" y1="63" x2="0" y2="91">
          <stop offset="0" stopColor="rgb(147,157,182)" />
          <stop offset=".32" stopColor="rgb(144,151,173)" />
          <stop offset=".39" stopColor="rgb(133,139,161)" />
          <stop offset=".46" stopColor="rgb(108,113,134)" />
          <stop offset=".54" stopColor="rgb(93,94,106)" />
          <stop offset=".61" stopColor="rgb(88,88,92)" />
          <stop offset="1" stopColor="rgb(92,92,96)" />
        </linearGradient>
        <linearGradient id="v-wmp-lobe-hot-dark" gradientUnits="userSpaceOnUse" x1="0" y1="63" x2="0" y2="91">
          <stop offset="0" stopColor="#f2f6ff" />
          <stop offset=".5" stopColor="#c8d8f4" />
          <stop offset="1" stopColor="#aec4ea" />
        </linearGradient>
        <linearGradient id="v-wmp-lobe-light" gradientUnits="userSpaceOnUse" x1="0" y1="63" x2="0" y2="91">
          <stop offset="0" stopColor="#5d6f86" />
          <stop offset=".45" stopColor="#46586d" />
          <stop offset=".55" stopColor="#34455a" />
          <stop offset="1" stopColor="#2b3a4a" />
        </linearGradient>
        <linearGradient id="v-wmp-lobe-hot-light" gradientUnits="userSpaceOnUse" x1="0" y1="63" x2="0" y2="91">
          <stop offset="0" stopColor="#3f8fe0" />
          <stop offset=".5" stopColor="#1f68b8" />
          <stop offset="1" stopColor="#16508f" />
        </linearGradient>
        <linearGradient id="v-wmp-lobe-down-light" gradientUnits="userSpaceOnUse" x1="0" y1="63" x2="0" y2="91">
          <stop offset="0" stopColor="#1d4f86" />
          <stop offset="1" stopColor="#123660" />
        </linearGradient>
        <linearGradient id="v-wmp-play" gradientUnits="userSpaceOnUse" x1="0" y1="50" x2="0" y2="104">
          <stop offset="0" stopColor="rgb(222,238,255)" />
          <stop offset=".11" stopColor="rgb(238,252,255)" />
          <stop offset=".37" stopColor="rgb(240,250,255)" />
          <stop offset=".5" stopColor="rgb(228,226,240)" />
          <stop offset=".59" stopColor="rgb(214,222,242)" />
          <stop offset=".74" stopColor="rgb(208,224,250)" />
          <stop offset="1" stopColor="rgb(182,234,253)" />
        </linearGradient>
        {/* The Copy glyph's gap: the back sheet stops short of the front one. */}
        <mask id="v-wmp-copy-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="56" height="52">
          <rect width="56" height="52" fill="#fff" />
          <rect x="22" y="17" width="23" height="27" rx="3.5" fill="#000" stroke="#000" strokeWidth="3" />
        </mask>
      </defs>
    </svg>
  )
}

/** A transport lobe's glyph: one blunt-tipped arrow, left (previous) or right (next). */
export function WmpLobeGlyph({ dir }: { dir: 'prev' | 'next' }) {
  return dir === 'prev' ? (
    <svg viewBox="440 42 140 74" aria-hidden="true">
      <path
        className="gf"
        d="M529 63 L506 73.5 Q504 77 506 80.5 L529 91 Z"
      />
    </svg>
  ) : (
    <svg viewBox="730 42 140 74" aria-hidden="true">
      <path
        className="gf"
        d="M786 63 L809 73.5 Q811 77 809 80.5 L786 91 Z"
      />
    </svg>
  )
}

/** The play orb's triangle, or its pause bars while playing. */
export function WmpPlayGlyph({ playing }: { playing: boolean }) {
  return (
    <svg viewBox="586 7 140 140" aria-hidden="true">
      {playing ? (
        <>
          <rect x="634" y="52" width="15" height="50" rx="3.5" fill="url(#v-wmp-play)" />
          <rect x="663" y="52" width="15" height="50" rx="3.5" fill="url(#v-wmp-play)" />
        </>
      ) : (
        <path fill="url(#v-wmp-play)" d="M642.5 49.3 L682 70.6 Q690 77 682 83.4 L642.5 104.7 Q638 107 638 102 L638 52 Q638 47 642.5 49.3 Z" />
      )}
    </svg>
  )
}
