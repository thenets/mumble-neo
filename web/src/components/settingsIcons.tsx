// The settings page's 16px task-pane icons, the info and warning glyphs and
// the back orb's arrow, drawn as in the Settings mock (the Administration
// sections' as in the Admin mock). All decorative
// (aria-hidden): the link or note around them carries the text.

import type { ReactElement } from 'react'

export type SettingsSectionId =
  | 'profile'
  | 'voice'
  | 'playback'
  | 'video'
  | 'shortcuts'
  | 'text'
  | 'appearance'
  | 'identity'
  | 'tokens'
  | 'connection'
  | 'diagnostics'
  | 'admin-overview'
  | 'admin-channels'
  | 'admin-groups'
  | 'admin-users'
  | 'admin-bans'
  | 'admin-server'

const svg = (children: ReactElement | ReactElement[]) => (
  <svg className="set-icon v-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    {children}
  </svg>
)

export const SECTION_ICONS: Record<SettingsSectionId, ReactElement> = {
  profile: svg([
    <circle key="h" cx="8" cy="5.5" r="3" fill="#9cc8f0" stroke="#2a5f8f" strokeWidth="1" />,
    <path key="b" d="M2.5 14.5c.4-3 2.7-4.7 5.5-4.7s5.1 1.7 5.5 4.7z" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth="1" strokeLinejoin="round" />,
  ]),
  voice: svg([
    <path key="m" d="M8 1.5a2.2 2.2 0 0 0-2.2 2.2v4.1a2.2 2.2 0 0 0 4.4 0V3.7A2.2 2.2 0 0 0 8 1.5z" fill="#d6e8f8" stroke="#2a5f8f" strokeWidth="1.1" />,
    <path key="s" d="M4 7.6a4 4 0 0 0 8 0M8 11.6v2.6M5.5 14.2h5" fill="none" stroke="#2a5f8f" strokeWidth="1.2" strokeLinecap="round" />,
  ]),
  playback: svg([
    <path key="b" d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11" fill="none" stroke="#3b3b3b" strokeWidth="1.3" />,
    <rect key="l" x="1.8" y="9.5" width="3.4" height="5" rx="1.2" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth="1" />,
    <rect key="r" x="10.8" y="9.5" width="3.4" height="5" rx="1.2" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth="1" />,
  ]),
  video: svg([
    <rect key="b" x="1.5" y="4" width="9" height="8" rx="1.4" fill="#d6e8f8" stroke="#2a5f8f" strokeWidth="1.1" />,
    <path key="l" d="M10.5 7.2l4-2.4v6.4l-4-2.4z" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth="1" strokeLinejoin="round" />,
  ]),
  shortcuts: svg([
    <rect key="k" x="1" y="4" width="14" height="8.5" rx="1.2" fill="#f4f4f4" stroke="#5f5f5f" strokeWidth="1" />,
    <path
      key="keys"
      d="M3.5 6.5h1M6 6.5h1M8.5 6.5h1M11 6.5h1.5M3.5 8.5h1M6 8.5h1M8.5 8.5h1M11 8.5h1.5M5 10.5h6"
      stroke="#5f5f5f"
      strokeWidth="1"
      strokeLinecap="round"
    />,
  ]),
  text: svg([
    <path key="b" d="M2 3h12v8H7.5L4.5 13.8V11H2z" fill="#fff3c4" stroke="#a07408" strokeWidth="1" strokeLinejoin="round" />,
    <path key="l" d="M4.5 6h7M4.5 8.2h4.5" stroke="#a07408" strokeWidth="1" strokeLinecap="round" />,
  ]),
  appearance: svg([
    <path
      key="p"
      d="M8 1.5a6.5 6.5 0 1 0 0 13c1.2 0 1.6-.8 1.1-1.7-.6-1-.1-2.3 1.2-2.3h1.7a2.5 2.5 0 0 0 2.5-2.5C14.5 4.4 11.6 1.5 8 1.5z"
      fill="#f7f1e3"
      stroke="#7a5a2a"
      strokeWidth="1"
    />,
    <circle key="a" cx="4.8" cy="7.5" r="1.2" fill="#d9412b" />,
    <circle key="b" cx="7" cy="4.6" r="1.2" fill="#2f8f2f" />,
    <circle key="c" cx="10.4" cy="5" r="1.2" fill="#2a6fc4" />,
    <circle key="d" cx="5.4" cy="10.8" r="1.2" fill="#e0a11b" />,
  ]),
  identity: svg([
    <circle key="o" cx="5" cy="8" r="3.5" fill="#f5d36a" stroke="#a07408" strokeWidth="1" />,
    <circle key="i" cx="4.4" cy="8" r="1" fill="#fff" stroke="#a07408" strokeWidth=".8" />,
    <path key="k" d="M8.5 8h6M12.5 8v2.5M14.5 8v2" fill="none" stroke="#a07408" strokeWidth="1.6" strokeLinecap="round" />,
  ]),
  tokens: svg([
    <path
      key="t"
      d="M1.5 5.5h13v2a1.5 1.5 0 0 0 0 3v2h-13v-2a1.5 1.5 0 0 0 0-3z"
      transform="translate(0 -1)"
      fill="#cfe6c4"
      stroke="#3d7a2a"
      strokeWidth="1"
      strokeLinejoin="round"
    />,
    <path key="p" d="M10.5 4.8v6.4" stroke="#3d7a2a" strokeWidth="1" strokeDasharray="1.2 1.2" />,
  ]),
  connection: svg([
    <circle key="g" cx="8" cy="8" r="6.5" fill="#bfe3f7" stroke="#2a5f8f" strokeWidth="1" />,
    <path
      key="m"
      d="M1.5 8h13M8 1.5c-2 2-2.8 4.2-2.8 6.5s.8 4.5 2.8 6.5M8 1.5c2 2 2.8 4.2 2.8 6.5s-.8 4.5-2.8 6.5"
      fill="none"
      stroke="#2a5f8f"
      strokeWidth="1"
    />,
    <path key="c" d="M3.2 4.5c1.3.8 2.9 1.2 4.8 1.2s3.5-.4 4.8-1.2" fill="none" stroke="#2f8f2f" strokeWidth="1.2" />,
  ]),
  diagnostics: svg([
    <rect key="s" x="1" y="2" width="14" height="12" rx="1.2" fill="#1f2a33" stroke="#3b3b3b" strokeWidth="1" />,
    <path key="w" d="M2.5 8.5h2.2l1.4-3.5 2.2 6 1.6-4 1.1 1.5h2.5" fill="none" stroke="#6ee35a" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />,
  ]),
  'admin-overview': svg([
    <rect key="f" x="1.5" y="2" width="13" height="10" rx="1" fill="#e9f3fc" stroke="#2a5f8f" />,
    <rect key="a" x="3.5" y="7" width="2" height="3.5" fill="#5a9ad6" />,
    <rect key="b" x="7" y="5" width="2" height="5.5" fill="#2f8f2f" />,
    <rect key="c" x="10.5" y="3.5" width="2" height="7" fill="#e0a11b" />,
    <path key="s" d="M5 14.5h6" stroke="#2a5f8f" strokeLinecap="round" />,
  ]),
  'admin-channels': svg([
    <path key="l" d="M4 5.5v7.25h4.5M4 7.75h4.5" fill="none" stroke="#5f5f5f" />,
    <rect key="r" x="1.5" y="1.5" width="5" height="4" rx=".8" fill="#f5d36a" stroke="#a07408" />,
    <rect key="a" x="8.5" y="6" width="6" height="3.5" rx=".8" fill="#9cc8f0" stroke="#2a5f8f" />,
    <rect key="b" x="8.5" y="11" width="6" height="3.5" rx=".8" fill="#9cc8f0" stroke="#2a5f8f" />,
  ]),
  'admin-groups': svg([
    <path key="s" d="M8 1.5l5.5 2v4c0 3.4-2.4 5.9-5.5 7-3.1-1.1-5.5-3.6-5.5-7v-4z" fill="#cfe6c4" stroke="#3d7a2a" strokeLinejoin="round" />,
    <circle key="h" cx="8" cy="6.3" r="1.7" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth=".8" />,
    <path key="b" d="M5.2 11.2c.3-1.7 1.4-2.6 2.8-2.6s2.5.9 2.8 2.6z" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth=".8" />,
  ]),
  'admin-users': svg([
    <rect key="c" x="1" y="3" width="14" height="10" rx="1.2" fill="#f4f4f4" stroke="#5f5f5f" />,
    <circle key="h" cx="5.2" cy="7" r="1.8" fill="#9cc8f0" stroke="#2a5f8f" strokeWidth=".8" />,
    <path key="b" d="M2.6 11.3c.3-1.4 1.3-2.2 2.6-2.2s2.3.8 2.6 2.2z" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth=".8" />,
    <path key="l" d="M9.5 6.5h3.5M9.5 8.5h3.5M9.5 10.5h2" stroke="#5f5f5f" strokeLinecap="round" />,
  ]),
  'admin-bans': svg([
    <circle key="c" cx="8" cy="8" r="6.2" fill="#fff" stroke="#c42b1c" strokeWidth="2" />,
    <path key="s" d="M3.7 3.7l8.6 8.6" stroke="#c42b1c" strokeWidth="2" />,
  ]),
  'admin-server': svg([
    <rect key="p" x="2" y="1.5" width="9" height="13" rx="1" fill="#e4e8ee" stroke="#5f5f5f" />,
    <path key="l" d="M4 4h5M4 6h5" stroke="#5f5f5f" strokeLinecap="round" />,
    <circle key="d" cx="4.5" cy="12" r=".8" fill="#2f8f2f" />,
    <circle key="g" cx="11.5" cy="10.5" r="3" fill="#9cc8f0" stroke="#2a5f8f" />,
    <circle key="i" cx="11.5" cy="10.5" r="1" fill="#fff" stroke="#2a5f8f" strokeWidth=".8" />,
  ]),
}

/** The breadcrumb's settings gear. */
export function GearIcon() {
  return (
    <svg className="set-crumbs__gear" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M12.78 6.52L14.47 6.69V9.31L12.78 9.48 12.42 10.33 13.5 11.65 11.65 13.5 10.33 12.42 9.48 12.78 9.31 14.47H6.69L6.52 12.78 5.67 12.42 4.35 13.5 2.5 11.65 3.58 10.33 3.22 9.48 1.53 9.31V6.69L3.22 6.52 3.58 5.67 2.5 4.35 4.35 2.5 5.67 3.58 6.52 3.22 6.69 1.53H9.31L9.48 3.22 10.33 3.58 11.65 2.5 13.5 4.35 12.42 5.67Z" strokeLinejoin="round" />
    </svg>
  )
}

/** The breadcrumb separator. */
export function CrumbArrow() {
  return (
    <svg className="set-crumbs__arrow" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M6 4l4 4-4 4" />
    </svg>
  )
}

/** The back orb's arrow. */
export function BackArrow() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M11 7H3.5M6.5 3.5L3 7l3.5 3.5" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The blue round "i" of the footer and information notes. */
export function InfoIcon() {
  return (
    <svg className="set-icon v-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="#2f7fd0" stroke="#1b5a9e" strokeWidth=".8" />
      <path d="M8 7v4.2M8 4.8h.01" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

/** The yellow warning triangle. */
export function WarningIcon() {
  return (
    <svg className="set-icon v-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.6L15 14H1z" fill="#f7d23c" stroke="#a07408" strokeWidth="1" strokeLinejoin="round" />
      <path d="M8 6v4M8 12h.01" stroke="#3b2a00" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}
