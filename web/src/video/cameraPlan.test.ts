import { describe, expect, it } from 'vitest'
import { autoShortSide, cameraDims, cameraLadder, captureConstraints, sameCap, viewCap, CAMERA_POINTS } from './cameraPlan'

const CFG = { maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 2_000_000 }
const sum = (ls: { bitrate: number }[]) => ls.reduce((a, l) => a + l.bitrate, 0)

describe('cameraDims', () => {
  it('keeps the capture shape, never upscales, fits either orientation', () => {
    expect(cameraDims(1280, 720, 540)).toEqual({ width: 960, height: 540 })
    expect(cameraDims(640, 480, 720)).toEqual({ width: 640, height: 480 })
    expect(cameraDims(720, 1280, 720, 1280, 720)).toEqual({ width: 720, height: 1280 })
    expect(cameraDims(1920, 1080, 720, 1280, 720)).toEqual({ width: 1280, height: 720 })
    const d = cameraDims(1278, 719, 360)
    expect(d.width % 2).toBe(0)
    expect(d.height % 2).toBe(0)
  })
})

describe('cameraLadder', () => {
  it('auto at 720p: the whole ladder, 30 -> 24 fps before each size step, 15 fps only at 360p', () => {
    const l = cameraLadder(1280, 720, 'auto', CFG)
    expect(l.map((s) => `${s.height}p${s.fps}`)).toEqual(['720p30', '720p24', '540p30', '540p24', '360p30', '360p24', '360p20', '360p15', '180p15'])
    expect(l[0]!.layers).toEqual([
      { width: 1280, height: 720, bitrate: 1_500_000 },
      { width: 640, height: 360, bitrate: 500_000 },
    ])
    expect(l[4]!.layers.map((x) => `${x.width}x${x.height}`)).toEqual(['640x360', '320x180'])
    expect(l.at(-1)!.layers).toEqual([{ width: 320, height: 180, bitrate: 150_000 }])
    for (const s of l) expect(sum(s.layers)).toBeLessThanOrEqual(CFG.maxBitrate)
  })

  it('each preset caps size, frame rate and bitrate', () => {
    const top = (q: Parameters<typeof cameraLadder>[2]) => cameraLadder(1280, 720, q, CFG)[0]!
    expect(top('high')).toMatchObject({ width: 1280, height: 720, fps: 30 })
    expect(top('mid')).toMatchObject({ width: 960, height: 540, fps: 30 })
    expect(sum(top('mid').layers)).toBe(1_000_000)
    expect(top('low')).toMatchObject({ width: 640, height: 360, fps: 30 })
    expect(sum(top('low').layers)).toBe(500_000)
    expect(cameraLadder(1280, 720, 'verylow', CFG)).toEqual([{ width: 320, height: 180, fps: 15, layers: [{ width: 320, height: 180, bitrate: 150_000 }] }])
    for (const q of ['mid', 'low'] as const) for (const s of cameraLadder(1280, 720, q, CFG)) expect(sum(s.layers)).toBeLessThanOrEqual(q === 'mid' ? 1_000_000 : 500_000)
  })

  it('follows the server limits', () => {
    const l = cameraLadder(1280, 720, 'auto', { maxWidth: 640, maxHeight: 360, maxFps: 15, maxBitrate: 400_000 })
    expect(l[0]).toMatchObject({ width: 640, height: 360, fps: 15 })
    for (const s of l) {
      expect(s.fps).toBeLessThanOrEqual(15)
      expect(sum(s.layers)).toBeLessThanOrEqual(400_000)
    }
    // Server defaults when none are announced.
    expect(cameraLadder(1280, 720, 'auto', { maxWidth: 0, maxHeight: 0, maxFps: 0, maxBitrate: 0 })[0]).toMatchObject({ width: 1280, height: 720, fps: 30 })
  })

  it('a small capture drops the steps it cannot fill, and a portrait capture stays upright', () => {
    const small = cameraLadder(640, 480, 'auto', CFG)
    expect(small[0]).toMatchObject({ width: 640, height: 480, fps: 30 })
    expect(new Set(small.map((s) => `${s.width}x${s.height}@${s.fps}`)).size).toBe(small.length)
    const upright = cameraLadder(720, 1280, 'auto', CFG)
    expect(upright[0]).toMatchObject({ width: 720, height: 1280 })
    expect(upright[0]!.layers[1]).toMatchObject({ width: 360, height: 640 })
  })

  it('the ladder points are ordered from best to cheapest', () => {
    for (let i = 1; i < CAMERA_POINTS.length; i++) expect(CAMERA_POINTS[i]!.bitrate).toBeLessThan(CAMERA_POINTS[i - 1]!.bitrate)
  })
})

describe('captureConstraints', () => {
  it('asks for the preset box within the server, never below 360p', () => {
    expect(captureConstraints('auto', CFG)).toEqual({ width: 1280, height: 720, frameRate: 30 })
    expect(captureConstraints('mid', CFG)).toEqual({ width: 960, height: 540, frameRate: 30 })
    expect(captureConstraints('verylow', CFG)).toEqual({ width: 640, height: 360, frameRate: 15 })
    expect(captureConstraints('auto', { maxWidth: 640, maxHeight: 480, maxFps: 20 })).toEqual({ width: 640, height: 480, frameRate: 20 })
  })
})

describe('viewer caps', () => {
  it('maps each preset to a CameraViewCap', () => {
    expect(viewCap('high', 360)).toEqual({ maxShortSide: 0, maxFps: 0, maxBitrate: 0 })
    expect(viewCap('mid', 0)).toEqual({ maxShortSide: 540, maxFps: 30, maxBitrate: 1_200_000 })
    expect(viewCap('low', 0)).toEqual({ maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 })
    expect(viewCap('verylow', 0)).toEqual({ maxShortSide: 180, maxFps: 8, maxBitrate: 150_000 })
    expect(viewCap('auto', 270)).toEqual({ maxShortSide: 270, maxFps: 0, maxBitrate: 0 })
  })

  it('auto takes the drawn short side in device pixels, rounded up to a step', () => {
    // A small tile (120 px or less): 180p; a grid tile of 160-200 px: 360p.
    expect(autoShortSide(213, 120, 1, 1280, 720)).toBe(180)
    expect(autoShortSide(284, 160, 1, 1280, 720)).toBe(360)
    expect(autoShortSide(320, 180, 1, 1280, 720)).toBe(360)
    // The same tile at dpr 2: 360 device pixels.
    expect(autoShortSide(320, 180, 2, 1280, 720)).toBe(360)
    // 10% under a step still counts as it; just over goes up.
    expect(autoShortSide(704, 396, 1, 1280, 720)).toBe(360)
    expect(autoShortSide(400, 225, 1, 1280, 720)).toBe(360)
    expect(autoShortSide(800, 450, 1, 1280, 720)).toBe(540)
    // A 4:3 camera in a wide tile: limited by the tile's height.
    expect(autoShortSide(800, 300, 1, 640, 480)).toBe(360)
    // Large: no limit. Unknown: no limit.
    expect(autoShortSide(1920, 1080, 1, 1280, 720)).toBe(0)
    expect(autoShortSide(0, 0, 1, 1280, 720)).toBe(0)
  })

  it('a small resize inside a step keeps the cap (no new request)', () => {
    const caps = [300, 310, 320, 330, 340].map((w) => viewCap('auto', autoShortSide(w, (w * 9) / 16, 1, 1280, 720)))
    for (const c of caps) expect(sameCap(c, caps[0])).toBe(true)
  })
})
