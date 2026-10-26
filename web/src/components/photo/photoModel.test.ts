// The photo viewer's pure parts: fit / zoom / pan maths with rotation, the
// conversation's pictures and stepping through them, the labels.
import { describe, expect, it } from 'vitest'
import type { ChatLine } from '../../contracts/domain'
import {
  clampPan,
  conversationPhotos,
  FIT_MARGIN,
  FIT_VIEW,
  fitScale,
  nextSlide,
  panBy,
  pannable,
  photoFileName,
  positionLabel,
  rotate,
  rotatedSize,
  scaleOf,
  sizeLabel,
  stepPhoto,
  toggleFit,
  typeLabel,
  whenLabel,
  ZOOM_MAX,
  ZOOM_MIN,
  zoomLabel,
  zoomTo,
  type View,
} from './photoModel'

const stage = { w: 1000 + 2 * FIT_MARGIN, h: 600 + 2 * FIT_MARGIN }
const wide = { w: 2000, h: 1000 }

describe('fit', () => {
  it('fits the picture in the stage less the margin', () => {
    expect(fitScale(wide, stage, 0)).toBeCloseTo(0.5)
    expect(fitScale({ w: 500, h: 1200 }, stage, 0)).toBeCloseTo(0.5)
  })

  it('never upscales a small picture', () => {
    expect(fitScale({ w: 200, h: 100 }, stage, 0)).toBe(1)
  })

  it('fits the rotated footprint: a quarter turn swaps the sides', () => {
    expect(rotatedSize(wide, 90)).toEqual({ w: 1000, h: 2000 })
    expect(rotatedSize(wide, -90)).toEqual({ w: 1000, h: 2000 })
    expect(rotatedSize(wide, 180)).toEqual(wide)
    expect(rotatedSize(wide, -270)).toEqual({ w: 1000, h: 2000 })
    expect(fitScale(wide, stage, 90)).toBeCloseTo(0.3)
  })

  it('stays positive on a stage smaller than the margins', () => {
    expect(fitScale(wide, { w: 10, h: 10 }, 0)).toBeGreaterThan(0)
  })
})

describe('zoom', () => {
  it('clamps to 10–800 %', () => {
    expect(scaleOf(zoomTo(FIT_VIEW, 50, wide, stage), wide, stage)).toBe(ZOOM_MAX)
    expect(scaleOf(zoomTo(FIT_VIEW, 0.001, wide, stage), wide, stage)).toBe(ZOOM_MIN)
  })

  it('returns to fit (and the centre) when it lands on the fitted scale', () => {
    const z = zoomTo(FIT_VIEW, 2, wide, stage, { x: 100, y: 50 })
    expect(z.zoom).toBe(2)
    const back = zoomTo(z, 0.5, wide, stage)
    expect(back).toEqual({ ...FIT_VIEW })
  })

  it('keeps the point under the pointer still', () => {
    const at = { x: 200, y: -100 }
    const v = zoomTo({ zoom: 1, rot: 0, pan: { x: 0, y: 0 } }, 2, wide, stage, at)
    // A picture point p (from the picture centre, in picture pixels) is drawn at pan + p * scale.
    const p = { x: (at.x - 0) / 1, y: (at.y - 0) / 1 }
    expect(v.pan.x + p.x * 2).toBeCloseTo(at.x)
    expect(v.pan.y + p.y * 2).toBeCloseTo(at.y)
  })

  it('zooms around the centre by default', () => {
    const v = zoomTo({ zoom: 1, rot: 0, pan: { x: 0, y: 0 } }, 2, wide, stage)
    expect(v.pan).toEqual({ x: 0, y: 0 })
  })

  it('toggles fit and actual size', () => {
    const actual = toggleFit(FIT_VIEW, wide, stage)
    expect(actual.zoom).toBe(1)
    expect(toggleFit({ ...actual, pan: { x: 30, y: 30 } }, wide, stage)).toEqual(FIT_VIEW)
    // A picture smaller than the stage is already at 100 %: actual size is fit.
    expect(toggleFit(FIT_VIEW, { w: 100, h: 100 }, stage).zoom).toBeNull()
  })

  it('labels fit and zoomed views', () => {
    expect(zoomLabel(FIT_VIEW, wide, stage)).toBe('Fit · 50%')
    expect(zoomLabel({ zoom: 1.25, rot: 0, pan: { x: 0, y: 0 } }, wide, stage)).toBe('125%')
  })
})

describe('pan', () => {
  it('only moves a picture larger than the stage, until its edge meets the stage edge', () => {
    // At 100 % the 2000×1000 picture overhangs the 1048×648 stage by 476 / 176 per side.
    expect(clampPan({ x: 9999, y: -9999 }, wide, 1, 0, stage)).toEqual({ x: 476, y: -176 })
    expect(clampPan({ x: 50, y: 50 }, wide, 0.5, 0, stage)).toEqual({ x: 0, y: 0 })
    expect(pannable(wide, 1, 0, stage)).toBe(true)
    expect(pannable(wide, fitScale(wide, stage, 0), 0, stage)).toBe(false)
  })

  it('clamps against the rotated footprint', () => {
    // Rotated, at 100 %: 1000×2000 → 0 sideways (1000 < 1048), 676 vertically.
    expect(clampPan({ x: 500, y: 9999 }, wide, 1, 90, stage)).toEqual({ x: 0, y: 676 })
  })

  it('drags by a delta, clamped', () => {
    const v: View = { zoom: 1, rot: 0, pan: { x: 470, y: 0 } }
    expect(panBy(v, { x: 20, y: -10 }, wide, stage).pan).toEqual({ x: 476, y: -10 })
  })

  it('keeps a zoom around a point inside the clamp', () => {
    const v = zoomTo({ zoom: 1, rot: 0, pan: { x: 0, y: 0 } }, 1.2, wide, stage, { x: -5000, y: 0 })
    const max = (wide.w * 1.2 - stage.w) / 2
    expect(Math.abs(v.pan.x)).toBeLessThanOrEqual(max)
  })
})

describe('rotate', () => {
  it('turns in quarter turns and fits again', () => {
    const v = rotate({ zoom: 3, rot: 0, pan: { x: 10, y: 10 } }, 1)
    expect(v).toEqual({ zoom: null, rot: 90, pan: { x: 0, y: 0 } })
    expect(rotate(rotate(v, -1), -1).rot).toBe(-90)
  })
})

/* ── The conversation's pictures ── */

let id = 0
function line(attachments: number, extra: Partial<ChatLine> = {}): ChatLine {
  id++
  return {
    id,
    from: 'mira',
    fromSession: 2,
    text: '',
    scope: 'channel',
    targetId: 1,
    at: 0,
    ...(attachments ? { attachments: Array.from({ length: attachments }, (_, i) => Uint8Array.of(id, i)) } : {}),
    ...extra,
  }
}

describe('the conversation’s pictures', () => {
  const lines = [line(1), line(0), line(2), line(1, { scope: 'system' }), line(1, { scope: 'direct' })]
  const list = conversationPhotos(lines)

  it('lists every attachment in message order, skipping system lines', () => {
    expect(list.map((p) => p.key)).toEqual([`${lines[0]!.id}:0`, `${lines[2]!.id}:0`, `${lines[2]!.id}:1`, `${lines[4]!.id}:0`])
    expect(list[2]!.index).toBe(1)
    expect(list[2]!.line).toBe(lines[2])
  })

  it('steps both ways and wraps', () => {
    const k = list.map((p) => p.key)
    expect(stepPhoto(list, k[0]!, 1)).toBe(k[1])
    expect(stepPhoto(list, k[0]!, -1)).toBe(k[3])
    expect(stepPhoto(list, k[3]!, 1)).toBe(k[0])
    expect(stepPhoto(list, 'gone', 1)).toBeNull()
  })

  it('follows the log: a picture that arrives is next after the last', () => {
    const more = conversationPhotos([...lines, line(1)])
    expect(stepPhoto(more, list[3]!.key, 1)).toBe(more[4]!.key)
  })

  it('plays a slide show forward, wrapping; nothing to show with one picture', () => {
    const k = list.map((p) => p.key)
    let cur = k[2]!
    const seen: string[] = []
    for (let i = 0; i < 4; i++) {
      cur = nextSlide(list, cur)!
      seen.push(cur)
    }
    expect(seen).toEqual([k[3], k[0], k[1], k[2]])
    expect(nextSlide(list.slice(0, 1), k[0]!)).toBeNull()
  })

  it('says where the picture is in the conversation', () => {
    expect(positionLabel(list, list[1]!.key)).toBe('2 of 4 pictures in this conversation')
    expect(positionLabel(list.slice(0, 1), list[0]!.key)).toBe('1 of 1 picture in this conversation')
  })
})

describe('labels', () => {
  it('names a picture after its hash and type', () => {
    expect(photoFileName(Uint8Array.of(0x1a, 0x2b, 0x3c, 0x4d, 0x5e), 'image/png')).toBe('image-1a2b3c4d.png')
    expect(photoFileName(Uint8Array.of(1, 2, 3, 4), 'image/jpeg')).toBe('image-01020304.jpg')
  })

  it('names the types it knows', () => {
    expect(typeLabel('image/webp')).toBe('WebP image')
    expect(typeLabel('application/octet-stream')).toBeNull()
  })

  it('formats sizes', () => {
    expect(sizeLabel(900)).toBe('900 bytes')
    expect(sizeLabel(412 * 1024)).toBe('412 KB')
    expect(sizeLabel(3 * 1024 * 1024 + 300_000)).toBe('3.3 MB')
  })

  it('says today and yesterday', () => {
    const now = new Date(2026, 9, 26, 22, 0).getTime()
    expect(whenLabel(new Date(2026, 9, 26, 21, 5).getTime(), now)).toMatch(/^Today, /)
    expect(whenLabel(new Date(2026, 9, 25, 21, 5).getTime(), now)).toMatch(/^Yesterday, /)
    expect(whenLabel(new Date(2026, 8, 1, 21, 5).getTime(), now)).toMatch(/2026/)
  })
})
