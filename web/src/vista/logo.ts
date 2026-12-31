// The logo's geometry and colours, copied from design/icons/art.mjs (the one
// definition of the mark). A copy, because the server image is built from web/
// without design/; logo.test.ts fails when the two differ.

/** The mark, in a 96×96 box: a solid capsule, and one round-capped stroke for the cradle and the stem. */
export const LOGO_MARK = {
  box: 96,
  cradle: 'M22 41 A26 26 0 0 0 74 41 M48 67 V83',
  stroke: 13,
  capsule: { x: 36, y: 7, width: 24, height: 46, rx: 12 },
} as const

export const LOGO_ACCENT = '#0B6BCB'
export const LOGO_GLOW = '#76E2A0'
