import { describe, expect, it } from 'vitest'
import { intersects, LEAK_MAX_SPOTS, LEAK_REACH, leakBackground, leakCandidate, pickColour, projectSpot, type Box, type LeakSpot } from './glassLeak'

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height, right: left + width, bottom: top + height })

describe('pickColour', () => {
  it('takes saturated, mid-light colours from computed values', () => {
    expect(pickColour('rgb(59, 165, 93)')).toEqual([59, 165, 93])
    expect(pickColour('rgba(226, 69, 31, 0.9)')).toEqual([226, 69, 31])
    expect(pickColour('rgb(226 69 31 / 0.9)')).toEqual([226, 69, 31])
    expect(pickColour('linear-gradient(rgb(240, 138, 108) 0%, rgb(216, 68, 30) 48%)')).toEqual([240, 138, 108])
  })

  it('ignores greys, near-black, near-white and mostly transparent colours', () => {
    expect(pickColour('rgb(128, 128, 128)')).toBeNull()
    expect(pickColour('rgb(27, 34, 41)')).toBeNull() // the dark client background
    expect(pickColour('rgb(250, 252, 255)')).toBeNull()
    expect(pickColour('rgba(59, 165, 93, 0.2)')).toBeNull()
    expect(pickColour('rgb(59 165 93 / 20%)')).toBeNull()
    expect(pickColour('rgba(0, 0, 0, 0)')).toBeNull()
  })

  it('returns null for anything without an rgb colour', () => {
    expect(pickColour('none')).toBeNull()
    expect(pickColour('')).toBeNull()
    expect(pickColour(undefined)).toBeNull()
    expect(pickColour('url("a.png")')).toBeNull()
    expect(pickColour('rgb(a, b, c)')).toBeNull()
  })
})

describe('projectSpot', () => {
  const frame = box(0, 0, 1000, 700)
  const client = box(8, 64, 984, 628)
  const green = [59, 165, 93] as const

  it('lands on the nearest client edge, level with the element', () => {
    // 20px from the right edge, vertically centred at y=300.
    const s = projectSpot(box(940, 290, 32, 20), client, frame, 1, green)!
    expect(s.x).toBe(992)
    expect(s.y).toBe(300)
    expect(s.alpha).toBeCloseTo(0.75 * (1 - 20 / LEAK_REACH))
    expect(s.size).toBeCloseTo(32 * 0.9 + 36)
    // Touching the top edge: full strength, x stays the element's centre.
    const t = projectSpot(box(100, 64, 40, 40), client, frame, 1, green)!
    expect([t.x, t.y, t.alpha]).toEqual([120, 64, 0.75])
  })

  it('fades out with distance and stops past the reach', () => {
    expect(projectSpot(box(300, 64 + LEAK_REACH + 1, 20, 20), box(8, 64, 984, 628), frame, 1, green)).toBeNull()
    const near = projectSpot(box(8 + 10, 300, 20, 20), client, frame, 1, green)!
    const far = projectSpot(box(8 + 90, 300, 20, 20), client, frame, 1, green)!
    expect(near.alpha).toBeGreaterThan(far.alpha)
  })

  it('undoes a scaled frame (zoom, transforms) into its own CSS pixels', () => {
    const scaled = projectSpot(box(1880, 580, 64, 40), box(16, 128, 1968, 1256), box(0, 0, 2000, 1400), 2, green)!
    const plain = projectSpot(box(940, 290, 32, 20), client, frame, 1, green)!
    expect(scaled.x).toBeCloseTo(plain.x)
    expect(scaled.y).toBeCloseTo(plain.y)
    expect(scaled.size).toBeCloseTo(plain.size)
    expect(scaled.alpha).toBeCloseTo(plain.alpha)
  })

  it('caps the glow size and survives a zero scale', () => {
    expect(projectSpot(box(8, 64, 400, 120), client, frame, 1, green)!.size).toBe(160)
    expect(projectSpot(box(100, 64, 40, 40), client, frame, 0, green)!.x).toBe(120)
  })
})

describe('leakCandidate', () => {
  const client = box(0, 0, 800, 600)
  it('skips tiny elements, whole surfaces and content scrolled out of view', () => {
    expect(leakCandidate(box(10, 10, 32, 32), client)).toBe(true)
    expect(leakCandidate(box(10, 10, 3, 32), client)).toBe(false)
    expect(leakCandidate(box(0, 0, 800, 200), client)).toBe(false) // a third of the area
    expect(leakCandidate(box(10, -80, 32, 32), client)).toBe(false) // scrolled above
    expect(intersects(box(10, -20, 32, 32), client)).toBe(true) // partly visible
  })
})

describe('leakBackground', () => {
  const spot = (alpha: number, x = 10): LeakSpot => ({ x, y: 20, size: 60, alpha, rgb: [59, 165, 93] })

  it('is none without spots', () => {
    expect(leakBackground([])).toBe('none')
  })

  it('paints the strongest spots first, at most LEAK_MAX_SPOTS', () => {
    const css = leakBackground([spot(0.2, 1), spot(0.7, 2)])
    expect(css).toBe(
      'radial-gradient(circle 60px at 2px 20px, rgba(59,165,93,0.70), rgba(59,165,93,0) 70%),' +
        'radial-gradient(circle 60px at 1px 20px, rgba(59,165,93,0.20), rgba(59,165,93,0) 70%)',
    )
    const many = leakBackground(Array.from({ length: 40 }, (_, i) => spot(i / 100)))
    expect(many.split('radial-gradient').length - 1).toBe(LEAK_MAX_SPOTS)
  })
})
