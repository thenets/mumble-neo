// The conversation window's 16px glyphs, drawn on the mock's 16-unit grid
// (design canvas: Main). Decorative: the control around each one carries the
// accessible name. Colour comes from currentColor unless the glyph has its
// own (the channel speaker, the server rack).

import type { ReactNode } from 'react'

export type ConvGlyph =
  | 'menu'
  | 'server'
  | 'channel'
  | 'screen'
  | 'whisper'
  | 'gear'
  | 'members'
  | 'mic'
  | 'mic-off'
  | 'headphones'
  | 'headphones-off'
  | 'enhance'
  | 'power'
  | 'attach'
  | 'rec'
  | 'speaker'
  | 'speaker-off'
  | 'expand'
  | 'shrink'
  | 'close'
  | 'restore'
  | 'camera'
  | 'video'
  | 'video-off'
  | 'pulse'

const PATHS: Record<ConvGlyph, ReactNode> = {
  menu: <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
  restore: <path d="M5.5 2.5h8v8M2.5 5.5h8v8h-8z" />,
  server: (
    <>
      <rect x="2.5" y="2.5" width="11" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="11" height="4.5" rx="1" />
      <path d="M5 4.75h.01M5 11.25h.01" />
    </>
  ),
  channel: (
    <>
      <path className="conv-glyph__fill" d="M2.5 6h2.5l3-2.5v9L5 10H2.5z" />
      <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9" />
    </>
  ),
  screen: (
    <>
      <rect x="1.5" y="2.5" width="13" height="9" rx="1" />
      <path d="M5.5 14h5M8 11.5V14" />
    </>
  ),
  whisper: <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />,
  gear: (
    <>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M12.78 6.52L14.47 6.69V9.31L12.78 9.48 12.42 10.33 13.5 11.65 11.65 13.5 10.33 12.42 9.48 12.78 9.31 14.47H6.69L6.52 12.78 5.67 12.42 4.35 13.5 2.5 11.65 3.58 10.33 3.22 9.48 1.53 9.31V6.69L3.22 6.52 3.58 5.67 2.5 4.35 4.35 2.5 5.67 3.58 6.52 3.22 6.69 1.53H9.31L9.48 3.22 10.33 3.58 11.65 2.5 13.5 4.35 12.42 5.67Z" strokeLinejoin="round" />
    </>
  ),
  members: (
    <>
      <circle cx="6" cy="5.5" r="2.5" />
      <path d="M1.5 13.5c.4-2.5 2.2-3.8 4.5-3.8s4.1 1.3 4.5 3.8M11 3.5a2.3 2.3 0 0 1 0 4.4M12.5 9.9c1.2.5 1.9 1.7 2 3.6" />
    </>
  ),
  mic: (
    <>
      <path d="M8 2a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0V4a2 2 0 0 0-2-2z" />
      <path d="M4 7.5a4 4 0 0 0 8 0M8 11.5V14M5.5 14h5" />
    </>
  ),
  'mic-off': (
    <>
      <path d="M8 2a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0V4a2 2 0 0 0-2-2z" />
      <path d="M4 7.5a4 4 0 0 0 8 0M8 11.5V14" />
      <path d="M2.5 2.5l11 11" />
    </>
  ),
  headphones: (
    <>
      <path d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11" />
      <rect x="2" y="10" width="3" height="4" rx="1" />
      <rect x="11" y="10" width="3" height="4" rx="1" />
    </>
  ),
  'headphones-off': (
    <>
      <path d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11" />
      <rect x="2" y="10" width="3" height="4" rx="1" />
      <rect x="11" y="10" width="3" height="4" rx="1" />
      <path d="M1.5 1.5l13 13" />
    </>
  ),
  enhance: <path d="M1.5 8h1.5M4.5 5v6M7 3v10M9.5 5.5v5M12 7v2M14.5 8h0" />,
  power: (
    <>
      <path d="M8 2v6" />
      <path d="M4.5 4.5a5 5 0 1 0 7 0" />
    </>
  ),
  attach: <path d="M11.5 7l-4.2 4.2a2.5 2.5 0 0 1-3.5-3.5l4.6-4.6a1.7 1.7 0 0 1 2.4 2.4l-4.5 4.5a.8.8 0 0 1-1.2-1.2L9 4.8" />,
  rec: (
    <>
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="2.6" fill="currentColor" />
    </>
  ),
  speaker: <path d="M2.5 6h2.5l3-2.5v9L5 10H2.5zM10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9" />,
  'speaker-off': <path d="M2.5 6h2.5l3-2.5v9L5 10H2.5zM10.5 6l4 4M14.5 6l-4 4" />,
  expand: <path d="M2.5 6V2.5H6M13.5 6V2.5H10M2.5 10v3.5H6M13.5 10v3.5H10" />,
  shrink: <path d="M6 2.5V6H2.5M10 2.5V6h3.5M6 13.5V10H2.5M10 13.5V10h3.5" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  /** Server status: a heartbeat trace over a baseline. */
  pulse: (
    <>
      <path d="M1.5 8.5h2.8l1.6-4.5 2.6 8 1.9-5.5 1 2h3.1" />
      <path d="M2.5 14h11" opacity="0.5" />
    </>
  ),
  camera: (
    <>
      <path d="M2 5h2.5L6 3h4l1.5 2H14v8H2z" />
      <circle cx="8" cy="8.5" r="2.5" />
    </>
  ),
  /** Camera video (a video camera); 'camera' is the photo one. */
  video: (
    <>
      <rect x="1.5" y="4" width="9" height="8" rx="1.2" />
      <path d="M10.5 7l4-2.5v7l-4-2.5" />
    </>
  ),
  'video-off': (
    <>
      <rect x="1.5" y="4" width="9" height="8" rx="1.2" />
      <path d="M10.5 7l4-2.5v7l-4-2.5M1.5 2l13 12" />
    </>
  ),
}

export function Glyph({ name, size = 16, className }: { name: ConvGlyph; size?: number; className?: string }) {
  return (
    <svg
      className={`conv-glyph conv-glyph--${name}${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  )
}

/** The tree's expander: an outlined triangle pointing right, a filled one pointing down-right when open. */
export function Expander({ open }: { open: boolean }) {
  return (
    <svg className="conv-expander" width="9" height="9" viewBox="0 0 9 9" aria-hidden="true" focusable="false">
      {open ? <path d="M7.5 1.5v6h-6z" fill="currentColor" /> : <path d="M2.5 1v7l4-3.5z" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />}
    </svg>
  )
}
