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
