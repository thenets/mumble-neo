// The photo viewer's zoom model (photoModel.ts): how far each input zooms
// (mouse notch, trackpad stream, pinch, keys, slider), the point that stays
// put (the pointer, the pinch midpoint, the stage centre), clamping and
// centring, rotation, and where the picture is drawn.
import { describe, expect, it } from 'vitest'
import {
  clampPan,
  FIT_MARGIN,
  FIT_VIEW,
  fitScale,
  panBy,
  pinchView,
  placement,
  rotatedSize,
  scaleOf,
  SLIDER_STEPS,
  sliderPos,
  sliderScale,
  stepScale,
  stepZoom,
  toggleFit,
  wheelFactor,
  WHEEL_MAX,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STOPS,
  zoomTo,
  type Point,
  type Size,
  type View,
} from './photoModel'

const stage = { w: 1000 + 2 * FIT_MARGIN, h: 600 + 2 * FIT_MARGIN }
const wide = { w: 2000, h: 1000 }
const view = (zoom: number | null, pan: Point = { x: 0, y: 0 }, rot = 0): View => ({ zoom, rot, pan })

/** Where picture point q (picture pixels from its centre, unrotated) is drawn: stage pixels from the centre. */
function drawn(v: View, q: Point, img: Size = wide): Point {
  const s = scaleOf(v, img, stage)
  const a = (v.rot * Math.PI) / 180
  const [c, n] = [Math.round(Math.cos(a)), Math.round(Math.sin(a))]
  return { x: v.pan.x + (q.x * c - q.y * n) * s, y: v.pan.y + (q.x * n + q.y * c) * s }
}
/** The picture point drawn at stage point p. */
function under(v: View, p: Point, img: Size = wide): Point {
  const s = scaleOf(v, img, stage)
  const a = (-v.rot * Math.PI) / 180
  const [c, n] = [Math.round(Math.cos(a)), Math.round(Math.sin(a))]
  const d = { x: (p.x - v.pan.x) / s, y: (p.y - v.pan.y) / s }
  return { x: d.x * c - d.y * n, y: d.x * n + d.y * c }
}
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const mouse = (deltaY: number) => ({ deltaY, deltaMode: 0, ctrlKey: false })

describe('the point that stays put', () => {
  // At 300 % the 2000×1000 picture overhangs the stage by far: no clamping near the middle.
  for (const rot of [0, 90, 180, -90]) {
    it(`a wheel zoom keeps the picture point under the pointer (turned ${rot}°)`, () => {
      const at = { x: 180, y: -90 }
      let v = view(3, { x: 40, y: -30 }, rot)
      const q = under(v, at)
      for (const dy of [-100, -100, 100, -3, -3, 3, 250]) {
        v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(dy)), wide, stage, at)
        expect(dist(drawn(v, q), at)).toBeLessThan(1e-9)
      }
    })
  }

  it('keys, the slider and the Fit button zoom around the stage centre', () => {
    let v = view(3, { x: 120, y: -50 })
    const q = under(v, { x: 0, y: 0 })
    v = stepZoom(v, 1, wide, stage)
    expect(scaleOf(v, wide, stage)).toBe(4)
    expect(dist(drawn(v, q), { x: 0, y: 0 })).toBeLessThan(1e-9)
    v = zoomTo(v, sliderScale(sliderPos(5), fitScale(wide, stage, 0)), wide, stage)
    expect(dist(drawn(v, q), { x: 0, y: 0 })).toBeLessThan(1e-9)
  })

  it('double-click goes to actual size around the point clicked', () => {
    const at = { x: 200, y: 100 }
    const q = under(FIT_VIEW, at)
    const v = toggleFit(FIT_VIEW, wide, stage, at)
    expect(v.zoom).toBe(1)
    expect(dist(drawn(v, q), at)).toBeLessThan(1e-9)
    expect(toggleFit(v, wide, stage, at)).toEqual(FIT_VIEW)
  })

  it('a pinch carries the point between the fingers along with them', () => {
    const start = view(2, { x: 30, y: 10 })
    const from = { x: -100, y: 40 }
    const to = { x: -60, y: 70 }
    const q = under(start, from)
    const v = pinchView(start, from, to, 1.5, wide, stage)
    expect(v.zoom).toBeCloseTo(3)
    expect(dist(drawn(v, q), to)).toBeLessThan(1e-9)
  })

  it('zooming in and out by the same amount comes back to the same view', () => {
    const at = { x: 150, y: 60 }
    let v = view(2, { x: 0, y: 0 })
    for (let i = 0; i < 50; i++) v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(-3)), wide, stage, at)
    for (let i = 0; i < 50; i++) v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(3)), wide, stage, at)
    expect(v.zoom).toBeCloseTo(2, 9)
    expect(v.pan.x).toBeCloseTo(0, 6)
    expect(v.pan.y).toBeCloseTo(0, 6)
  })
})

describe('clamping and centring', () => {
  it('centres a picture smaller than the stage, whatever the pointer', () => {
    const v = zoomTo(view(1, { x: 400, y: 100 }), 0.3, wide, stage, { x: 500, y: 300 })
    expect(v.pan).toEqual({ x: 0, y: 0 })
  })

  it('centres only the axis on which the picture is the smaller', () => {
    // At 0.6: 1200×600 in a 1048×648 stage: overhangs sideways only.
    const v = zoomTo(view(1, { x: 300, y: 100 }), 0.6, wide, stage, { x: 300, y: 100 })
    expect(v.pan.y).toBe(0)
    expect(Math.abs(v.pan.x)).toBeLessThanOrEqual((1200 - stage.w) / 2)
  })

  it('never opens a gap at an edge while the picture is larger than the stage', () => {
    // Dragged hard into the bottom right corner, then zoomed out at that corner, notch by notch.
    let v = panBy(view(3), { x: 1e5, y: 1e5 }, wide, stage)
    const corner = { x: stage.w / 2 - 10, y: stage.h / 2 - 10 }
    for (let i = 0; i < 20; i++) {
      v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(100)), wide, stage, corner)
      const s = scaleOf(v, wide, stage)
      const r = rotatedSize(wide, v.rot)
      for (const [size, st, p] of [
        [r.w * s, stage.w, v.pan.x],
        [r.h * s, stage.h, v.pan.y],
      ] as const) {
        if (size >= st) expect(Math.abs(p)).toBeLessThanOrEqual((size - st) / 2 + 1e-9)
        else expect(p).toBe(0)
      }
    }
  })

  it('landing on the fitted scale is fit, centred', () => {
    const fit = fitScale(wide, stage, 0)
    expect(zoomTo(view(2, { x: 200, y: 50 }), fit * 1.001, wide, stage, { x: 300, y: 0 })).toEqual(FIT_VIEW)
  })

  it('clamps the turned footprint', () => {
    expect(clampPan({ x: 500, y: 9999 }, wide, 1, 90, stage)).toEqual({ x: 0, y: 676 })
  })

  it('stays within 10–800 %', () => {
    let v = view(7)
    for (let i = 0; i < 10; i++) v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(-100)), wide, stage)
    expect(v.zoom).toBe(ZOOM_MAX)
    for (let i = 0; i < 40; i++) v = zoomTo(v, scaleOf(v, wide, stage) * wheelFactor(mouse(100)), wide, stage)
    expect(v.zoom).toBe(ZOOM_MIN)
  })
})

describe('how far the wheel zooms', () => {
  it('a mouse notch (100 px) is ×1.2 either way', () => {
    expect(wheelFactor(mouse(-100))).toBeCloseTo(1.2)
    expect(wheelFactor(mouse(100))).toBeCloseTo(1 / 1.2)
  })

  it('a notch in lines (Firefox: 3 lines) is the same notch', () => {
    expect(wheelFactor({ deltaY: -3, deltaMode: 1, ctrlKey: false })).toBeCloseTo(1.2)
  })

  it('a trackpad zooms in proportion to the distance swiped, not per event', () => {
    let f = 1
    for (let i = 0; i < 50; i++) f *= wheelFactor(mouse(-3))
    expect(f).toBeCloseTo(1.2 ** 1.5) // 150 px: one and a half notches
    let g = 1
    for (let i = 0; i < 150; i++) g *= wheelFactor(mouse(-1))
    expect(g).toBeCloseTo(f) // the same 150 px in smaller events
  })

  it('no single event zooms by more than WHEEL_MAX', () => {
    expect(wheelFactor(mouse(-1000))).toBeCloseTo(WHEEL_MAX)
    expect(wheelFactor(mouse(1000))).toBeCloseTo(1 / WHEEL_MAX)
    expect(wheelFactor({ deltaY: -2, deltaMode: 2, ctrlKey: false })).toBeCloseTo(WHEEL_MAX)
  })

  it('a pinch (ctrl + small deltas) follows the fingers: e^(-deltaY / 100)', () => {
    let f = 1
    for (let i = 0; i < 20; i++) f *= wheelFactor({ deltaY: -2.5, deltaMode: 0, ctrlKey: true })
    expect(f).toBeCloseTo(Math.exp(0.5))
  })

  it('ctrl + a mouse notch is still one notch', () => {
    expect(wheelFactor({ deltaY: -100, deltaMode: 0, ctrlKey: true })).toBeCloseTo(1.2)
  })

  it('sideways scrolling (no deltaY) does not zoom', () => {
    expect(wheelFactor(mouse(0))).toBe(1)
  })
})

describe('the zoom stops (+ / -)', () => {
  it('walks the stops, fit counting as one', () => {
    const fit = 0.6
    const up: number[] = []
    for (let s = fit, n; (n = stepScale(s, fit, 1)) !== s; s = n) up.push(n)
    expect(up).toEqual([0.67, 1, 1.5, 2, 3, 4, 6, 8])
    const down: number[] = []
    for (let s = 1, n; (n = stepScale(s, fit, -1)) !== s; s = n) down.push(n)
    expect(down).toEqual([0.67, 0.6, 0.5, 0.25, 0.1])
  })

  it('goes from an in-between scale to the nearest stop that way', () => {
    expect(stepScale(1.23, 0.6, 1)).toBe(1.5)
    expect(stepScale(1.23, 0.6, -1)).toBe(1)
  })

  it('treats a scale within half a percent of a stop as on it', () => {
    expect(stepScale(0.998, 0.4, 1)).toBe(1.5)
  })

  it('stays put at the ends', () => {
    expect(stepScale(ZOOM_MAX, 0.5, 1)).toBe(ZOOM_MAX)
    expect(stepScale(ZOOM_MIN, 0.5, -1)).toBe(ZOOM_MIN)
  })

  it('- from the stop above fit comes back to fit itself', () => {
    expect(fitScale(wide, stage, 0)).toBe(0.5) // a stop too
    expect(stepZoom(view(1), -1, wide, stage).zoom).toBe(0.67)
    expect(stepZoom(view(0.67, { x: 80, y: 0 }), -1, wide, stage)).toEqual(FIT_VIEW)
    const odd = { w: 1800, h: 1000 } // fit 0.555…
    expect(stepZoom(view(0.67), -1, odd, stage).zoom).toBeNull()
  })

  it('every stop is a calm step: ×1.5 at most between neighbours above 25 %', () => {
    for (let i = 2; i < ZOOM_STOPS.length; i++) expect(ZOOM_STOPS[i]! / ZOOM_STOPS[i - 1]!).toBeLessThanOrEqual(2)
    for (let i = 3; i < ZOOM_STOPS.length; i++) expect(ZOOM_STOPS[i]! / ZOOM_STOPS[i - 1]!).toBeLessThanOrEqual(1.5)
  })
})

describe('the slider', () => {
  it('is logarithmic: every position zooms by the same ratio', () => {
    const ratio = (ZOOM_MAX / ZOOM_MIN) ** (1 / SLIDER_STEPS)
    for (const p of [5, 20, 70, 95]) expect(sliderScale(p + 1, 0.42) / sliderScale(p, 0.42)).toBeCloseTo(ratio)
    expect(sliderScale(0, 0.42)).toBeCloseTo(ZOOM_MIN)
    expect(sliderScale(SLIDER_STEPS, 0.42)).toBeCloseTo(ZOOM_MAX)
  })

  it('snaps to the stops and fit, so 100 % can be hit', () => {
    for (const z of [...ZOOM_STOPS, 0.42]) expect(sliderScale(sliderPos(z), 0.42)).toBe(z)
  })

  it('moves one position for each arrow press, never stuck on a snapped stop', () => {
    for (let p = 0; p < SLIDER_STEPS; p++) expect(sliderPos(sliderScale(p, 0.42))).toBe(p)
  })
})

describe('where the picture is drawn', () => {
  it('centres it, and puts its turned footprint’s corner on a whole pixel', () => {
    const odd = { w: 1001, h: 641 }
    for (const rot of [0, 90]) {
      const p = placement(view(1, { x: 0.3, y: 0.7 }, rot), { w: 333, h: 211 }, odd)
      const r = rotatedSize({ w: p.w, h: p.h }, rot)
      const cx = p.left + p.w / 2
      const cy = p.top + p.h / 2
      expect(Math.abs(cx - (odd.w / 2 + 0.3))).toBeLessThanOrEqual(0.5)
      expect(Math.abs(cy - (odd.h / 2 + 0.7))).toBeLessThanOrEqual(0.5)
      expect(Number.isInteger(cx - r.w / 2)).toBe(true)
      expect(Number.isInteger(cy - r.h / 2)).toBe(true)
    }
  })

  it('sizes the box to the scale', () => {
    const p = placement(view(2), wide, stage)
    expect([p.w, p.h]).toEqual([4000, 2000])
  })
})
