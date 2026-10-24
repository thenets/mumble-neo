// Glass colour leak, the DOM part (the maths is in glassLeak.ts). Every
// `intervalMs` it looks for saturated content near the client area's edges
// and paints matching glows on the frame's leak layer. Throttled: one scan
// per interval, in idle time where the browser offers it, at most
// MAX_SCANNED elements; skipped while the tab is hidden; off (layer cleared)
// under prefers-reduced-motion or the Appearance setting's reduced motion
// (data-reduce-motion on <html>). GlassWindow uses it; a screen that builds
// its own frame can too.

import { useEffect, type RefObject } from 'react'
import { LEAK_REACH, leakBackground, leakCandidate, pickColour, projectSpot, type LeakSpot } from './glassLeak'

/** Elements looked at per scan; the rest of a huge client area is skipped. */
const MAX_SCANNED = 2000

export interface GlassLeakOptions {
  /** Off: the layer stays clear. Default on. */
  enabled?: boolean
  /** Time between scans, ms. Default 1200 (the mock's). */
  intervalMs?: number
}

/** Whether animation-like effects should stay still right now. */
export function motionReduced(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-reduce-motion')) return true
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** One scan: the glows `client`'s content casts on `frame`. */
export function scanLeak(frame: HTMLElement, client: HTMLElement): LeakSpot[] {
  const fr = frame.getBoundingClientRect()
  const k = fr.width / frame.offsetWidth || 1
  const cr = client.getBoundingClientRect()
  const spots: LeakSpot[] = []
  const all = client.querySelectorAll('*')
  const n = Math.min(all.length, MAX_SCANNED)
  for (let i = 0; i < n; i++) {
    const el = all[i]!
    const r = el.getBoundingClientRect()
    // Size and position first: they are cheap once layout is done, and rule
    // out nearly everything before the style lookup.
    if (!leakCandidate(r, cr)) continue
    const edge = Math.min(r.left - cr.left, cr.right - r.right, r.top - cr.top, cr.bottom - r.bottom)
    if (edge / k > LEAK_REACH) continue
    const cs = getComputedStyle(el)
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue
    const rgb =
      pickColour(cs.backgroundImage) ??
      pickColour(cs.backgroundColor) ??
      (el instanceof SVGElement ? (pickColour(cs.fill) ?? pickColour(cs.stroke)) : null)
    if (!rgb) continue
    const spot = projectSpot(r, cr, fr, k, rgb)
    if (spot) spots.push(spot)
  }
  return spots
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
}

/**
 * Paint `leakRef` (an absolutely placed layer inside `frameRef`) with the
 * light `clientRef`'s content casts. Cleans up on unmount.
 */
export function useGlassLeak(
  frameRef: RefObject<HTMLElement | null>,
  clientRef: RefObject<HTMLElement | null>,
  leakRef: RefObject<HTMLElement | null>,
  { enabled = true, intervalMs = 1200 }: GlassLeakOptions = {},
): void {
  useEffect(() => {
    if (!enabled) return
    const w = window as IdleWindow
    let idle: number | null = null
    let painted = false

    const clear = () => {
      const leak = leakRef.current
      if (leak && painted) leak.style.background = 'none'
      painted = false
    }
    const paint = () => {
      idle = null
      const frame = frameRef.current
      const client = clientRef.current
      const leak = leakRef.current
      if (!frame || !client || !leak || document.hidden) return
      if (motionReduced()) return clear()
      leak.style.background = leakBackground(scanLeak(frame, client))
      painted = true
    }
    const tick = () => {
      if (document.hidden || idle !== null) return
      if (motionReduced()) return clear()
      idle = w.requestIdleCallback ? w.requestIdleCallback(paint, { timeout: 500 }) : window.setTimeout(paint, 0)
    }

    const first = window.setTimeout(tick, 60)
    const timer = window.setInterval(tick, intervalMs)
    const onVisible = () => {
      if (!document.hidden) tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      if (idle !== null) {
        if (w.cancelIdleCallback) w.cancelIdleCallback(idle)
        else window.clearTimeout(idle)
      }
      clear()
    }
  }, [enabled, intervalMs, frameRef, clientRef, leakRef])
}
