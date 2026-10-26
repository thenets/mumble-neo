// The avatar pipeline's arithmetic: sniffing (format, size, EXIF
// orientation), working sizes, crop, format choice and the fit under the
// server's byte limit.

import { describe, expect, it } from 'vitest'
import {
  AVATAR_SIZES,
  AVATAR_TYPES,
  Q_FLOOR,
  Q_MAX,
  Q_MIN,
  WORK_LONG,
  WORK_SHORT,
  avatarFormats,
  centreCrop,
  fitPasses,
  clampCrop,
  cropRect,
  extensionFormat,
  fitAvatar,
  kb,
  orientedSize,
  outputSizes,
  panCrop,
  rasterSize,
  readout,
  sniffImage,
  tooSmallMessage,
  undecodableMessage,
  workingSize,
  zoomCrop,
  type Encoded,
} from './avatarImage'

const bytes = (...parts: (string | number[])[]) => {
  const out: number[] = []
  for (const p of parts) {
    if (typeof p === 'string') for (const ch of p) out.push(ch.charCodeAt(0))
    else out.push(...p)
  }
  return new Uint8Array(out)
}
const be16 = (n: number) => [n >> 8, n & 0xff]
const le16 = (n: number) => [n & 0xff, n >> 8]
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]

/** A JPEG's head: SOI, an APP1 Exif block with orientation (in either byte order), then SOF0. */
function jpeg(w: number, h: number, orientation?: number, little = false): Uint8Array {
  const r16 = little ? le16 : be16
  const r32 = little ? le32 : be32
  const app1: number[] = []
  if (orientation !== undefined) {
    const tiff = [...bytes(little ? 'II' : 'MM'), ...r16(42), ...r32(8), ...r16(1), ...r16(0x0112), ...r16(3), ...r32(1), ...r16(orientation), 0, 0, ...r32(0)]
    const body = [...bytes('Exif\0\0'), ...tiff]
    app1.push(0xff, 0xe1, ...be16(body.length + 2), ...body)
  }
  const app0 = [0xff, 0xe0, ...be16(16), ...bytes('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]
  const sof = [0xff, 0xc0, ...be16(17), 8, ...be16(h), ...be16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  return bytes([0xff, 0xd8], app0, app1, sof, [0xff, 0xda])
}

describe('sniffing', () => {
  it('reads PNG, GIF, BMP and WebP sizes from the header', () => {
    expect(sniffImage(bytes([0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(6000), be32(4000)))).toEqual({ format: 'PNG', width: 6000, height: 4000 })
    expect(sniffImage(bytes('GIF89a', le16(320), le16(200), [0, 0]))).toEqual({ format: 'GIF', width: 320, height: 200 })
    const bmp = bytes('BM', new Array(16).fill(0), le32(640), le32(-480 >>> 0), [0, 0])
    expect(sniffImage(bmp)).toEqual({ format: 'BMP', width: 640, height: 480 })
    const vp8 = bytes('RIFF', le32(100), 'WEBP', 'VP8 ', le32(80), [0, 0, 0, 0x9d, 0x01, 0x2a], le16(800), le16(600))
    expect(sniffImage(vp8)).toEqual({ format: 'WebP', width: 800, height: 600 })
    // VP8L: 14-bit width-1 and height-1, packed little-endian after the 0x2f signature.
    const packed = (800 - 1) | ((600 - 1) << 14)
    const vp8l = bytes('RIFF', le32(100), 'WEBP', 'VP8L', le32(80), [0x2f], le32(packed))
    expect(sniffImage(vp8l)).toEqual({ format: 'WebP', width: 800, height: 600 })
    const vp8x = bytes('RIFF', le32(100), 'WEBP', 'VP8X', le32(10), [0x10, 0, 0, 0], [(7999) & 0xff, (7999 >> 8) & 0xff, 0], [(5999) & 0xff, (5999 >> 8) & 0xff, 0])
    expect(sniffImage(vp8x)).toEqual({ format: 'WebP', width: 8000, height: 6000 })
  })

  it('reads a JPEG frame size and its EXIF orientation, in either byte order', () => {
    expect(sniffImage(jpeg(6000, 4000))).toEqual({ format: 'JPEG', width: 6000, height: 4000 })
    expect(sniffImage(jpeg(4032, 3024, 6))).toEqual({ format: 'JPEG', width: 4032, height: 3024, orientation: 6 })
    expect(sniffImage(jpeg(4032, 3024, 8, true))).toEqual({ format: 'JPEG', width: 4032, height: 3024, orientation: 8 })
    // A truncated head still names the format.
    expect(sniffImage(jpeg(10, 10).subarray(0, 12)).format).toBe('JPEG')
  })

  it('names the formats a browser may not open', () => {
    const ftyp = (major: string, ...compat: string[]) => bytes(be32(16 + 4 * compat.length), 'ftyp', major, be32(0), ...compat)
    expect(sniffImage(ftyp('heic', 'mif1', 'heic')).format).toBe('HEIC')
    expect(sniffImage(ftyp('mif1', 'mif1', 'heic')).format).toBe('HEIC')
    expect(sniffImage(ftyp('avif', 'mif1', 'avif')).format).toBe('AVIF')
    expect(sniffImage(ftyp('mif1', 'mif1')).format).toBe('HEIF')
    expect(sniffImage(bytes('II*\0', [8, 0, 0, 0])).format).toBe('TIFF')
    expect(sniffImage(bytes('II*\0', [8, 0, 0, 0]), 'IMG_1.DNG').format).toBe('RAW')
    expect(sniffImage(bytes([0xff, 0x0a, 0, 0])).format).toBe('JPEG XL')
    expect(sniffImage(bytes('8BPS', [0, 1])).format).toBe('Photoshop (PSD)')
    expect(sniffImage(bytes('%PDF-1.7')).format).toBe('PDF')
    expect(sniffImage(bytes([0, 0, 1, 0, 1, 0])).format).toBe('ICO')
    expect(sniffImage(bytes('hello'), 'notes.txt')).toEqual({ format: '' })
    expect(sniffImage(bytes('????'), 'photo.HEIC').format).toBe('HEIC')
    expect(extensionFormat('a.jpeg')).toBe('JPEG')
    expect(extensionFormat('noext')).toBe('')
  })

  it('knows an SVG by its text or its type', () => {
    expect(sniffImage(bytes([0xef, 0xbb, 0xbf], '  <?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'))).toEqual({ format: 'SVG', svg: true })
    expect(sniffImage(bytes('<svg>')).svg).toBe(true)
    expect(sniffImage(bytes('<html>'), 'x.html', 'text/html').svg).toBeUndefined()
    expect(sniffImage(bytes('x'), 'x.svg', 'image/svg+xml').svg).toBe(true)
  })

  it('says why a file did not open, naming the format', () => {
    expect(undecodableMessage({ format: 'HEIC' })).toBe('This browser cannot open HEIC images. Save the picture as PNG or JPEG and choose it again.')
    expect(undecodableMessage({ format: 'PNG' })).toMatch(/^That PNG image could not be read/)
    expect(undecodableMessage({ format: 'PDF' })).toMatch(/not an image/)
    expect(undecodableMessage({ format: '' })).toMatch(/^That file is not an image/)
  })
})

describe('sizes', () => {
  it('orientation 5–8 turns the picture a quarter', () => {
    for (const o of [1, 2, 3, 4]) expect(orientedSize(4000, 3000, o)).toEqual({ width: 4000, height: 3000 })
    for (const o of [5, 6, 7, 8]) expect(orientedSize(4000, 3000, o)).toEqual({ width: 3000, height: 4000 })
    expect(orientedSize(4000, 3000)).toEqual({ width: 4000, height: 3000 })
  })

  it('decodes big pictures small, small ones as they are', () => {
    expect(workingSize(800, 600)).toEqual({ width: 800, height: 600, scaled: false })
    expect(workingSize(6000, 4000)).toEqual({ width: 1536, height: WORK_SHORT, scaled: true })
    // 50 MP.
    const big = workingSize(8660, 5773)
    expect(big.scaled && Math.min(big.width, big.height)).toBe(WORK_SHORT)
    // A panorama: the long side is the bound.
    expect(workingSize(40000, 2000)).toEqual({ width: WORK_LONG, height: 410, scaled: true })
  })

  it('rasterises vectors with a WORK_SHORT short side, upscaling', () => {
    expect(rasterSize(24, 24)).toEqual({ width: WORK_SHORT, height: WORK_SHORT })
    expect(rasterSize(300, 150)).toEqual({ width: 2048, height: WORK_SHORT })
    expect(rasterSize(1000, 10).width).toBe(WORK_LONG / 2)
  })

  it('never upscales the output past the crop', () => {
    expect(outputSizes(1024)).toEqual(AVATAR_SIZES)
    expect(outputSizes(100)).toEqual([100, 96, 64, 48, 32])
    expect(outputSizes(10)).toEqual([32])
  })
})

describe('crop', () => {
  it('starts centred and covering', () => {
    expect(centreCrop(600, 400)).toEqual({ zoom: 1, cx: 300, cy: 200 })
    expect(cropRect(centreCrop(600, 400), 600, 400)).toEqual({ sx: 100, sy: 0, side: 400 })
  })

  it('stays inside the picture', () => {
    expect(clampCrop({ zoom: 1, cx: 0, cy: 0 }, 600, 400)).toEqual({ zoom: 1, cx: 200, cy: 200 })
    expect(clampCrop({ zoom: 9, cx: 600, cy: 400 }, 600, 400)).toEqual({ zoom: 4, cx: 550, cy: 350 })
    expect(clampCrop({ zoom: 0.2, cx: 300, cy: 200 }, 600, 400).zoom).toBe(1)
  })

  it('pans by view pixels, dragging the picture along', () => {
    // 400 px of picture in a 200 px view: 2 picture px per view px.
    const c = panCrop(centreCrop(600, 400), 20, 0, 200, 600, 400)
    expect(c.cx).toBe(260)
    expect(panCrop(c, -1000, 0, 200, 600, 400).cx).toBe(400)
  })

  it('zooms about the centre, within 1–4', () => {
    expect(zoomCrop(centreCrop(600, 400), 2, 600, 400)).toEqual({ zoom: 2, cx: 300, cy: 200 })
    expect(zoomCrop(centreCrop(600, 400), 10, 600, 400).zoom).toBe(4)
    expect(zoomCrop(centreCrop(600, 400), 0.1, 600, 400).zoom).toBe(1)
  })
})

describe('format choice', () => {
  it('prefers WebP, then PNG for transparency or JPEG for a photo', () => {
    expect(avatarFormats(AVATAR_TYPES, false)).toEqual(['image/webp', 'image/jpeg', 'image/png'])
    expect(avatarFormats(AVATAR_TYPES, true)).toEqual(['image/webp', 'image/png', 'image/jpeg'])
  })

  it('a transparent picture keeps alpha down to 128 px before it is flattened', () => {
    expect(fitPasses(AVATAR_TYPES, false, AVATAR_SIZES)).toEqual([[['image/webp', 'image/jpeg', 'image/png'], AVATAR_SIZES]])
    expect(fitPasses(AVATAR_TYPES, true, AVATAR_SIZES)).toEqual([
      [['image/webp', 'image/png'], [256, 192, 128]],
      [['image/webp', 'image/png', 'image/jpeg'], AVATAR_SIZES],
    ])
    // Nothing to flatten into, or nothing that keeps alpha: one pass.
    expect(fitPasses(['image/png'], true, AVATAR_SIZES)).toEqual([[['image/png'], AVATAR_SIZES]])
    expect(fitPasses(['image/jpeg'], true, AVATAR_SIZES)).toEqual([[['image/jpeg'], AVATAR_SIZES]])
    expect(fitPasses(AVATAR_TYPES, true, [64, 32])).toEqual([[['image/webp', 'image/png', 'image/jpeg'], [64, 32]]])
  })

  it('only what the server allows', () => {
    expect(avatarFormats(['image/png', 'image/jpeg'], true)).toEqual(['image/png', 'image/jpeg'])
    expect(avatarFormats(['image/jpeg'], false)).toEqual(['image/jpeg'])
    expect(avatarFormats(['image/gif'], false)).toEqual([])
  })
})

describe('fit', () => {
  /** A fake encoder: lossy bytes grow with area and quality, PNG with area only; logs each call. */
  function encoder(opts: { webp?: boolean; perPx?: number; png?: number } = {}) {
    const calls: [number, string, number | undefined][] = []
    const enc = async (px: number, type: string, q?: number): Promise<Encoded | null> => {
      calls.push([px, type, q])
      if (type === 'image/webp' && opts.webp === false) return { size: 10, type: 'image/png' }
      const area = px * px
      const size = type === 'image/png' ? area * (opts.png ?? 3) : Math.round(area * (opts.perPx ?? 1) * (0.1 + q!))
      return { size, type }
    }
    return { enc, calls }
  }

  it('takes the top quality at the full size when it fits', async () => {
    const { enc, calls } = encoder()
    const f = await fitAvatar(enc, 128 << 10, ['image/webp', 'image/jpeg'])
    expect(f).toMatchObject({ px: 256, type: 'image/webp', quality: Q_MAX })
    expect(calls).toHaveLength(1)
  })

  it('bisects quality under the limit before going a size down', async () => {
    const { enc } = encoder()
    const limit = 256 * 256 * 0.7 // fits up to q 0.6
    const f = (await fitAvatar(enc, limit, ['image/webp']))!
    expect(f.px).toBe(256)
    expect(f.blob.size).toBeLessThanOrEqual(limit)
    expect(f.quality!).toBeGreaterThan(0.55)
    expect(f.quality!).toBeLessThanOrEqual(0.6)
  })

  it('steps the size down when even Q_MIN does not fit, and goes to Q_FLOOR at the last size', async () => {
    const { enc } = encoder()
    const f = (await fitAvatar(enc, 128 * 128 * (0.1 + Q_MIN), ['image/webp']))!
    expect(f.px).toBe(128)
    const last = (await fitAvatar(enc, Math.ceil(32 * 32 * (0.1 + Q_FLOOR)), ['image/webp']))!
    expect(last).toMatchObject({ px: 32, quality: Q_FLOOR })
  })

  it('skips a type the browser does not encode (WebP in Safari)', async () => {
    const { enc, calls } = encoder({ webp: false })
    const f = (await fitAvatar(enc, 128 << 10, ['image/webp', 'image/jpeg']))!
    expect(f.type).toBe('image/jpeg')
    expect(calls.filter((c) => c[1] === 'image/webp')).toHaveLength(1)
  })

  it('PNG has no quality: next type, then next size', async () => {
    const { enc } = encoder({ png: 3 })
    // PNG 256² = 196608 > limit; JPEG fits at 256.
    expect(await fitAvatar(enc, 100_000, ['image/png', 'image/jpeg'])).toMatchObject({ px: 256, type: 'image/jpeg' })
    // PNG only: a size down.
    expect(await fitAvatar(enc, 100_000, ['image/png'])).toMatchObject({ px: 128, type: 'image/png' })
  })

  it('null when nothing fits, or avatars are off', async () => {
    const { enc } = encoder()
    expect(await fitAvatar(enc, 50, ['image/webp', 'image/jpeg', 'image/png'])).toBeNull()
    expect(await fitAvatar(enc, 0, ['image/webp'])).toBeNull()
  })

  it('always under the limit, across limits', async () => {
    const { enc } = encoder({ perPx: 2.3 })
    for (let limit = 300; limit < 400_000; limit = Math.round(limit * 1.7)) {
      const f = await fitAvatar(enc, limit, avatarFormats(AVATAR_TYPES, false))
      if (f) expect(f.blob.size).toBeLessThanOrEqual(limit)
    }
  })
})

describe('words', () => {
  it('sizes in KB', () => {
    expect(kb(38 * 1024 + 100)).toBe('38 KB')
    expect(kb(2560)).toBe('2.5 KB')
    expect(kb(128 << 10)).toBe('128 KB')
    expect(readout(256, 'image/webp', 38 * 1024)).toBe('256 × 256 · WebP · 38 KB')
    expect(readout(128, 'image/jpeg', 900)).toBe('128 × 128 · JPEG · 0.9 KB')
  })

  it('says the limit when nothing fits', () => {
    expect(tooSmallMessage(300)).toBe('The server allows avatars of 0.3 KB at most; even a 32 × 32 picture does not fit.')
    expect(tooSmallMessage(0)).toBe('This server does not accept avatars.')
  })
})
