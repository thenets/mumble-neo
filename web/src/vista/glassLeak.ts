// Glass colour leak, the pure part: light from saturated content near a
// window's edge glows into its glass frame. useGlassLeak.ts walks the DOM and
// paints the result; these helpers decide which colours count, where each
// glow sits on the frame and how strong it is. Ported from glassLeak() in the
// design mocks (Main.dc.html), with one fix: content scrolled out of the
// client area no longer leaks at full strength.

export type Rgb = readonly [number, number, number]

/** A DOMRect-like box, in viewport pixels. */
export interface Box {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface LeakSpot {
  /** Centre on the frame, in the frame's own (unscaled) CSS pixels. */
  x: number
  y: number
  /** Radius of the glow, px. */
  size: number
  alpha: number
  rgb: Rgb
}

/** Content further than this (px) from the client area's edge does not leak. */
export const LEAK_REACH = 110
/** At most this many glows are painted (the strongest). */
export const LEAK_MAX_SPOTS = 28
/** An element covering more than this share of the client area is a surface, not a light. */
export const LEAK_MAX_AREA = 0.25
/** Elements smaller than this (px) on either side are ignored. */
export const LEAK_MIN_SIDE = 4

/**
 * The first colour in a computed CSS value (a background-color, or the first
 * stop of a gradient), if it is saturated and mid-light enough to glow:
 * greys, near-black, near-white and mostly transparent colours do not.
 * Accepts the legacy `rgba(r, g, b, a)` that getComputedStyle returns and the
 * modern `rgb(r g b / a)`.
 */
export function pickColour(css: string | null | undefined): Rgb | null {
  const m = /rgba?\(([^)]+)\)/.exec(css ?? '')
  if (!m) return null
  const p = m[1]!
    .split(/[\s,/]+/)
    .filter(Boolean)
    // getComputedStyle never writes channels as percentages; an alpha may be one.
    .map((v) => (v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v)))
  if (p.length < 3 || p.slice(0, 3).some((v) => !Number.isFinite(v))) return null
  if (p.length > 3 && p[3]! < 0.35) return null
  const r = p[0]! / 255
  const g = p[1]! / 255
  const b = p[2]! / 255
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  const l = (mx + mn) / 2
  const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1))
  return s > 0.4 && l > 0.2 && l < 0.85 ? [Math.round(p[0]!), Math.round(p[1]!), Math.round(p[2]!)] : null
}

/** Whether box `el` shows inside `client` at all (scrolled-away content does not leak). */
export function intersects(el: Box, client: Box): boolean {
  return el.right > client.left && el.left < client.right && el.bottom > client.top && el.top < client.bottom
}

/**
 * Where an element's light lands on the frame: the point of the client
 * area's nearest edge level with it, fading with distance from that edge.
 * `scale` is the frame's rendered size over its CSS size (transforms, zoom).
 * Null when the element is too far from every edge.
 */
export function projectSpot(el: Box, client: Box, frame: Box, scale: number, rgb: Rgb): LeakSpot | null {
  const k = scale > 0 && Number.isFinite(scale) ? scale : 1
  const dl = el.left - client.left
  const dr = client.right - el.right
  const dt = el.top - client.top
  const db = client.bottom - el.bottom
  const m = Math.min(dl, dr, dt, db)
  const d = Math.max(0, m / k)
  if (d > LEAK_REACH) return null
  let x = (el.left + el.right) / 2
  let y = (el.top + el.bottom) / 2
  if (m === dl) x = client.left
  else if (m === dr) x = client.right
  else if (m === dt) y = client.top
  else y = client.bottom
  return {
    x: (x - frame.left) / k,
    y: (y - frame.top) / k,
    size: Math.min(160, (Math.max(el.width, el.height) / k) * 0.9 + 36),
    alpha: 0.75 * (1 - d / LEAK_REACH),
    rgb,
  }
}

/** Whether an element of this size can be a light at all (before any style lookup). */
export function leakCandidate(el: Box, client: Box): boolean {
  if (el.width < LEAK_MIN_SIDE || el.height < LEAK_MIN_SIDE) return false
  if (el.width * el.height > client.width * client.height * LEAK_MAX_AREA) return false
  return intersects(el, client)
}

/** The leak layer's background: the strongest spots as radial glows, or 'none'. */
export function leakBackground(spots: readonly LeakSpot[], max = LEAK_MAX_SPOTS): string {
  const top = [...spots].sort((a, b) => b.alpha - a.alpha).slice(0, max)
  if (!top.length) return 'none'
  return top
    .map((p) => {
      const c = p.rgb.join(',')
      return `radial-gradient(circle ${p.size.toFixed(0)}px at ${p.x.toFixed(0)}px ${p.y.toFixed(0)}px, rgba(${c},${p.alpha.toFixed(2)}), rgba(${c},0) 70%)`
    })
    .join(',')
}
