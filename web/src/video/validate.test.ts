import { describe, expect, it } from 'vitest'
import { GopChecker, codecAllowed, layerDecl, parseFrame, type FrameInfo, type ShareDecl } from './validate'

// The shared corpus in server/internal/vp9/testdata: the golden vectors
// (manifest.json, from src/video/lab/gen-vectors.mjs) and the mutation
// corpus labelled by the Go validator (mutations.json). TS must give the
// same verdict and FrameInfo as Go for every one.

const fs = (await import('node:fs' as string)) as {
  readFileSync(p: string | URL): Uint8Array
  readFileSync(p: string | URL, e: string): string
}
const testdata = new URL('../../../server/internal/vp9/testdata/', import.meta.url)
const readJSON = <T>(name: string): T => JSON.parse(fs.readFileSync(new URL(name, testdata), 'utf8')) as T
const readBin = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(new URL(file, testdata)))

interface Manifest {
  codecs: { codec: string; allowed: boolean }[]
  vectors: { name: string; file: string; decl: ShareDecl; verdict: 'ok' | 'invalid'; info?: FrameInfo; note?: string }[]
  gops: { name: string; decl: ShareDecl & { temporalLayers?: number }; frames: { file: string; k: boolean; t?: number; verdict: string }[] }[]
}

interface Mutation {
  base: string
  ops: (string | number)[][]
  w: number
  h: number
  ok: boolean
  info?: number[]
}

const manifest = readJSON<Manifest>('manifest.json')
const bases = new Map(manifest.vectors.map((v) => [v.name, readBin(v.file)]))

/** The edits of mutations_test.go, applied to a copy. */
function applyOps(b: Uint8Array, ops: (string | number)[][]): Uint8Array {
  let x = Array.from(b)
  for (const [kind, p, v] of ops as [string, number, number][]) {
    switch (kind) {
      case 'f':
        x[p >> 3] = x[p >> 3]! ^ (0x80 >> (p & 7))
        break
      case 's':
        x[p] = v
        break
      case 'i':
        x.splice(p, 0, v)
        break
      case 'd':
        x.splice(p, 1)
        break
      case 't':
        x = x.slice(0, p)
        break
      default:
        throw new Error(`unknown op ${kind}`)
    }
  }
  return Uint8Array.from(x)
}

describe('validate: golden vectors', () => {
  it('has the corpus', () => {
    expect(manifest.vectors.length).toBeGreaterThan(100)
  })

  for (const v of manifest.vectors) {
    it(`${v.name}: ${v.verdict}${v.note ? ` (${v.note})` : ''}`, () => {
      const info = parseFrame(bases.get(v.name)!, v.decl)
      expect(info).toEqual(v.verdict === 'ok' ? v.info : null)
    })
  }

  it('codec allowlist', () => {
    for (const c of manifest.codecs) expect(codecAllowed(c.codec), c.codec).toBe(c.allowed)
  })

  it('rejects declarations VP9 cannot code', () => {
    const k = bases.get('real/s320-00')!
    expect(parseFrame(k, { codec: 'vp09.00.10.08', width: 320, height: 180 })).not.toBeNull()
    for (const [w, h] of [[0, 180], [320, -1], [320.5, 180], [NaN, 180], [65537, 180]]) {
      expect(parseFrame(k, { codec: 'vp09.00.10.08', width: w!, height: h! })).toBeNull()
    }
  })

  it('never throws on prefixes', () => {
    for (const v of manifest.vectors) {
      const b = bases.get(v.name)!.subarray(0, 300)
      for (let n = 0; n < b.length; n++) parseFrame(b.subarray(0, n), v.decl)
    }
  })
})

describe('validate: GOP sequences', () => {
  for (const g of manifest.gops) {
    it(g.name, () => {
      const gop = new GopChecker()
      const got = g.frames.map((f) => (gop.check(f.k, readBin(f.file), g.decl, f.t ?? 0, g.decl.temporalLayers ?? 0) ? 'ok' : 'rejected'))
      expect(got).toEqual(g.frames.map((f) => (f.verdict === 'ok' ? 'ok' : 'rejected')))
    })
  }
})

describe('validate: parity with Go on the mutation corpus', () => {
  const { cases } = readJSON<{ cases: Mutation[] }>('mutations.json')

  it('has the corpus', () => {
    expect(cases.length).toBeGreaterThan(1000)
  })

  it('agrees on every case', () => {
    const mismatches: string[] = []
    cases.forEach((c, i) => {
      const b = applyOps(bases.get(c.base)!, c.ops)
      const info = parseFrame(b, { codec: 'vp09.00.10.08', width: c.w, height: c.h })
      const want = c.ok ? { keyframe: c.info![0] === 1, shown: c.info![1] === 1, frames: c.info![2] } : null
      if (JSON.stringify(info) !== JSON.stringify(want)) {
        mismatches.push(`case ${i} (${c.base} ${JSON.stringify(c.ops)}): TS ${JSON.stringify(info)}, Go ${JSON.stringify(want)}`)
      }
    })
    expect(mismatches.slice(0, 20)).toEqual([])
  })
})

describe('validate: layers (screen-share-v2)', () => {
  const S320 = { codec: 'vp09.00.10.08', width: 320, height: 180 }
  const key = readBin('real/s320-00.bin')
  const inter = readBin('real/s320-01.bin')

  it('checks each stream against its layer\'s size', () => {
    const info = {
      codec: 'vp09.00.10.08',
      width: 640,
      height: 360,
      layers: [
        { width: 640, height: 360 },
        { width: 320, height: 180 },
      ],
    }
    expect(layerDecl(info, 0)).toEqual({ codec: 'vp09.00.10.08', width: 640, height: 360 })
    expect(layerDecl(info, 1)).toEqual(S320)
    for (const bad of [2, -1, 0.5, NaN]) expect(layerDecl(info, bad)).toBeNull()
    // A 320x180 keyframe is valid on layer 1 and not on layer 0.
    expect(parseFrame(key, layerDecl(info, 1)!)).not.toBeNull()
    expect(parseFrame(key, layerDecl(info, 0)!)).toBeNull()
    // No layer list: one layer of the declared size.
    expect(layerDecl({ codec: 'vp09.00.10.08', width: 320, height: 180 }, 0)).toEqual(S320)
    expect(layerDecl({ codec: 'vp09.00.10.08', width: 320, height: 180, layers: [] }, 1)).toBeNull()
  })

  it('flag T: below the temporal layer count, 0 on the keyframe', () => {
    const run = (frames: [boolean, Uint8Array, number][], layers: number) => {
      const g = new GopChecker()
      return frames.map(([k, b, t]) => (g.check(k, b, S320, t, layers) ? 'ok' : 'rejected'))
    }
    expect(run([[true, key, 0], [false, inter, 2], [false, inter, 1]], 3)).toEqual(['ok', 'ok', 'ok'])
    expect(run([[true, key, 0], [false, inter, 3]], 3)).toEqual(['ok', 'rejected'])
    expect(run([[true, key, 1]], 3)).toEqual(['rejected'])
    // None declared (0 or 1): T must be 0.
    for (const n of [0, 1]) expect(run([[true, key, 0], [false, inter, 1]], n)).toEqual(['ok', 'rejected'])
    // After the first failure the stream stays failed.
    expect(run([[true, key, 0], [false, inter, 2], [false, inter, 0]], 2)).toEqual(['ok', 'rejected', 'rejected'])
    // The default (as the shared GOP vectors call it) is no temporal layers.
    const g = new GopChecker()
    expect(g.check(true, key, S320)).not.toBeNull()
  })
})
