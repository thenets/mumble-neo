import { describe, expect, it } from 'vitest'
import { GopChecker, codecAllowed, parseFrame, type FrameInfo, type ShareDecl } from './validate'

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
  gops: { name: string; decl: ShareDecl; frames: { file: string; k: boolean; verdict: string }[] }[]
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
      const got = g.frames.map((f) => (gop.check(f.k, readBin(f.file), g.decl) ? 'ok' : 'rejected'))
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
