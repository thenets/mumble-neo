// The chat image pipeline's arithmetic: which pictures go out unchanged,
// the sizes a too-big one is tried at (aspect kept, never past the server's
// side), the output type (JPEG for a photo, WebP or PNG to keep
// transparency), the fit under the live byte limit, and the refusals.

import { describe, expect, it } from 'vitest'
import { sniffImage, undecodableMessage, type Encoded } from './avatarImage'
import {
  CHAT_MAX_SIDE,
  CHAT_MIN_SIDE,
  chatPasses,
  chatSides,
  fitChatImage,
  fitWithin,
  sendAsIs,
  sizeAt,
  tooLargeMessage,
} from './chatImageFit'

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

const png = (w: number, h: number) => bytes([0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(w), be32(h), [8, 6, 0, 0, 0])
function jpeg(w: number, h: number, orientation?: number): Uint8Array {
  const app1: number[] = []
  if (orientation !== undefined) {
    const tiff = [...bytes('MM'), ...be16(42), ...be32(8), ...be16(1), ...be16(0x0112), ...be16(3), ...be32(1), ...be16(orientation), 0, 0, ...be32(0)]
    const body = [...bytes('Exif\0\0'), ...tiff]
    app1.push(0xff, 0xe1, ...be16(body.length + 2), ...body)
  }
  const sof = [0xff, 0xc0, ...be16(17), 8, ...be16(h), ...be16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  return bytes([0xff, 0xd8], app1, sof, [0xff, 0xda])
}
const webp = (w: number, h: number) => bytes('RIFF', le32(30), 'WEBP', 'VP8X', le32(10), [0x10, 0, 0, 0], [(w - 1) & 0xff, ((w - 1) >> 8) & 0xff, 0], [(h - 1) & 0xff, ((h - 1) >> 8) & 0xff, 0])
const gif = (w: number, h: number) => bytes('GIF89a', le16(w), le16(h), [0, 0, 0])
const bmp = (w: number, h: number) => bytes('BM', le32(0), le32(0), le32(54), le32(40), le32(w), le32(h), le16(1), le16(24))
const bmff = (brand: string) => bytes(be32(24), 'ftyp', brand, be32(0), 'mif1', brand)

const LIMITS = { maxBytes: 4 << 20, maxSide: CHAT_MAX_SIDE }

describe('sendAsIs: what goes out unchanged', () => {
  it.each([
    ['PNG', png(800, 600), 'image/png'],
    ['JPEG', jpeg(800, 600), 'image/jpeg'],
    ['JPEG, upright EXIF', jpeg(800, 600, 1), 'image/jpeg'],
    ['WebP', webp(800, 600), 'image/webp'],
    ['GIF (animation kept)', gif(320, 240), 'image/gif'],
  ] as const)('%s within the limits is sent as it is', (_, head, type) => {
    expect(sendAsIs(sniffImage(head), 300_000, LIMITS)).toBe(type)
  })

  it.each([
    ['BMP', bmp(800, 600)],
    ['AVIF', bmff('avif')],
    ['HEIC', bmff('heic')],
  ] as const)('%s is converted (the server takes PNG, JPEG, WebP and GIF)', (_, head) => {
    const info = sniffImage(head)
    expect(info.format).toBe(_)
    expect(sendAsIs(info, 300_000, LIMITS)).toBeNull()
  })

  it('a JPEG turned by EXIF is re-encoded upright', () => {
    expect(sendAsIs(sniffImage(jpeg(800, 600, 6)), 300_000, LIMITS)).toBeNull()
  })

  it('over the byte limit, or past the side, is converted', () => {
    expect(sendAsIs(sniffImage(png(800, 600)), LIMITS.maxBytes + 1, LIMITS)).toBeNull()
    expect(sendAsIs(sniffImage(png(CHAT_MAX_SIDE + 1, 600)), 1000, LIMITS)).toBeNull()
    expect(sendAsIs(sniffImage(png(800, 600)), 1000, { maxBytes: 4 << 20, maxSide: 640 })).toBeNull()
  })

  it('an empty file, or one whose size the header does not state, is never sent unchanged', () => {
    expect(sendAsIs(sniffImage(png(800, 600)), 0, LIMITS)).toBeNull()
    expect(sendAsIs({ format: 'PNG' }, 1000, LIMITS)).toBeNull()
  })
})

describe('sizes', () => {
  it('fitWithin scales down (never up) to the side, keeping the aspect', () => {
    expect(fitWithin(800, 600, 4096)).toEqual({ width: 800, height: 600, scaled: false })
    expect(fitWithin(6000, 4000, 4096)).toEqual({ width: 4096, height: 2731, scaled: true })
    expect(fitWithin(1000, 8000, 2048)).toEqual({ width: 256, height: 2048, scaled: true })
  })

  it('chatSides: the long side first (at most the server’s), then three quarters each step, down to the smallest', () => {
    const s = chatSides(6000, 4000, 4096)
    expect(s[0]).toBe(4096)
    expect(s[1]).toBe(3072)
    expect(s[s.length - 1]).toBeGreaterThanOrEqual(CHAT_MIN_SIDE)
    for (let i = 1; i < s.length; i++) expect(s[i]!).toBeLessThan(s[i - 1]!)
    // A small picture starts at its own size.
    expect(chatSides(300, 200, 4096)).toEqual([300])
  })

  it('sizeAt keeps the aspect for a long side', () => {
    expect(sizeAt(6000, 4000, 3072)).toEqual({ width: 3072, height: 2048 })
    expect(sizeAt(4000, 6000, 3072)).toEqual({ width: 2048, height: 3072 })
  })
})

describe('output type', () => {
  it('a photo goes out as JPEG (WebP if the browser has no JPEG encoder)', () => {
    expect(chatPasses(false, [2048, 1536])).toEqual([[['image/jpeg', 'image/webp'], [2048, 1536]]])
  })

  it('a transparent picture tries the types that keep it (WebP, PNG) first, and is flattened to JPEG only as a last resort', () => {
    const passes = chatPasses(true, [2048, 1536, 1152])
    expect(passes[0]).toEqual([['image/webp', 'image/png'], [2048, 1536, 1152]])
    expect(passes[1]![0]).toContain('image/jpeg')
  })
})

/** An encoder whose output grows with the pixels and the quality: bytes ≈ w·h·k(q). */
function encoder(w: number, h: number, perPixel: Record<string, number>, unsupported: string[] = []) {
  const calls: { long: number; type: string; quality?: number }[] = []
  const encode = async (long: number, type: string, quality?: number): Promise<Encoded & { width: number; height: number }> => {
    calls.push({ long, type, ...(quality !== undefined ? { quality } : {}) })
    const s = sizeAt(w, h, long)
    // A browser without the type hands back PNG.
    const out = unsupported.includes(type) ? 'image/png' : type
    const k = (perPixel[out] ?? 1) * (quality ?? 1)
    return { size: Math.ceil(s.width * s.height * k), type: out, width: s.width, height: s.height }
  }
  return { encode, calls }
}

describe('fitChatImage', () => {
  it('a photo that fits as JPEG goes out as JPEG', async () => {
    const { encode } = encoder(3000, 2000, { 'image/jpeg': 0.3, 'image/webp': 0.2 })
    const fit = await fitChatImage(encode, 4 << 20, false, chatSides(3000, 2000, 4096))
    expect(fit).toMatchObject({ type: 'image/jpeg', px: 3000 })
  })

  it('an oversize PNG photo ends under both the byte and the side limit, aspect kept', async () => {
    const limits = { maxBytes: 2 << 20, maxSide: 4096 }
    const { encode } = encoder(6000, 4000, { 'image/png': 3, 'image/jpeg': 0.5, 'image/webp': 0.35 })
    const sides = chatSides(6000, 4000, limits.maxSide)
    const fit = await fitChatImage(encode, limits.maxBytes, false, sides)
    expect(fit).not.toBeNull()
    expect(fit!.blob.size).toBeLessThanOrEqual(limits.maxBytes)
    expect(fit!.px).toBeLessThanOrEqual(limits.maxSide)
    // A photo is never sent as PNG: JPEG, or WebP when that keeps a larger size.
    expect(['image/jpeg', 'image/webp']).toContain(fit!.type)
    const s = sizeAt(6000, 4000, fit!.px)
    expect(s.width / s.height).toBeCloseTo(1.5, 2)
  })

  it('keeps transparency: WebP, or PNG where the browser cannot encode WebP', async () => {
    const limits = { maxBytes: 4 << 20, maxSide: 4096 }
    const sides = chatSides(1200, 800, limits.maxSide)
    const a = await fitChatImage(encoder(1200, 800, { 'image/webp': 0.3, 'image/png': 2 }).encode, limits.maxBytes, true, sides)
    expect(a!.type).toBe('image/webp')
    const b = await fitChatImage(encoder(1200, 800, { 'image/png': 2 }, ['image/webp']).encode, limits.maxBytes, true, sides)
    expect(b!.type).toBe('image/png')
  })

  it('null when even the smallest size at the lowest quality does not fit', async () => {
    const { encode } = encoder(6000, 4000, { 'image/jpeg': 50, 'image/webp': 50, 'image/png': 50 })
    expect(await fitChatImage(encode, 1000, false, chatSides(6000, 4000, 4096))).toBeNull()
  })

  it('a server that takes no attachments fits nothing', async () => {
    const { encode, calls } = encoder(100, 100, {})
    expect(await fitChatImage(encode, 0, false, [100])).toBeNull()
    expect(calls).toHaveLength(0)
  })
})

describe('refusals', () => {
  it('a file no browser decodes is refused, naming what it is', () => {
    expect(undecodableMessage(sniffImage(bytes('%PDF-1.7')))).toMatch(/PDF/)
    expect(undecodableMessage(sniffImage(bytes('hello world'), 'notes.txt'))).toMatch(/not an image/)
    expect(undecodableMessage(sniffImage(bmff('heic')))).toMatch(/cannot open HEIC/)
  })

  it('too large says the limit', () => {
    expect(tooLargeMessage(2 << 20)).toMatch(/2 MB/)
    expect(tooLargeMessage(0)).toMatch(/does not take attachments/)
  })
})
