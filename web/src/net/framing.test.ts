import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { sizeDelimitedDecodeStream } from '@bufbuild/protobuf/wire'
import { FrameError, FrameReader, MAX_FRAME, encodeFrame, encodeMessageFrame, writeFrame } from './framing'
import { ServerMessageSchema } from './proto/gen/neo/v1/neo_pb'

/** Seeded PRNG so failures reproduce. */
export function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]!)
      else c.close()
    },
  })
}

/** Random chunking, including empty chunks and single bytes. */
function split(b: Uint8Array, rand: () => number): Uint8Array[] {
  const out: Uint8Array[] = []
  let off = 0
  while (off < b.length) {
    const n = rand() < 0.1 ? 0 : 1 + Math.floor(rand() * Math.min(64, b.length - off))
    out.push(b.slice(off, off + n))
    off += n
  }
  return out
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

describe('framing', () => {
  it('reads frames regardless of chunk splits', async () => {
    for (let seed = 1; seed <= 50; seed++) {
      const rand = rng(seed)
      const payloads: Uint8Array[] = []
      for (let i = 0; i < 20; i++) {
        const len = rand() < 0.1 ? 0 : rand() < 0.1 ? 200 + Math.floor(rand() * 400) : Math.floor(rand() * 40)
        payloads.push(Uint8Array.from({ length: len }, () => Math.floor(rand() * 256)))
      }
      const wire = concat(payloads.map((p) => encodeFrame(p)))
      const r = new FrameReader(streamOf(split(wire, rand)))
      for (const p of payloads) expect(await r.read()).toEqual(p)
      expect(await r.read()).toBeNull()
    }
  })

  it('mixes frames and raw bytes', async () => {
    const raw = Uint8Array.from({ length: 5000 }, (_, i) => i & 0xff)
    const wire = concat([encodeFrame(Uint8Array.of(1, 2, 3)), raw, encodeFrame(Uint8Array.of(4))])
    const r = new FrameReader(streamOf(split(wire, rng(99))))
    expect(await r.read()).toEqual(Uint8Array.of(1, 2, 3))
    expect(await r.readBytes(5000)).toEqual(raw)
    expect(await r.read()).toEqual(Uint8Array.of(4))
    expect(await r.atEnd()).toBe(true)
  })

  it('reads a kind byte then frames', async () => {
    const wire = concat([Uint8Array.of(0x13), encodeFrame(Uint8Array.of(7, 7))])
    const r = new FrameReader(streamOf(split(wire, rng(3))))
    expect(await r.readByte()).toBe(0x13)
    expect(await r.read()).toEqual(Uint8Array.of(7, 7))
    expect(await r.readByte()).toBeNull()
  })

  it('rejects an oversize frame from its length prefix alone', async () => {
    // Only the prefix is sent: the reader must fail without waiting for the body.
    const prefix = encodeFrame(new Uint8Array(MAX_FRAME + 1), MAX_FRAME + 1).slice(0, 3)
    await expect(new FrameReader(streamOf([prefix])).read()).rejects.toMatchObject({ kind: 'oversize' })
    expect(() => encodeFrame(new Uint8Array(MAX_FRAME + 1))).toThrow(FrameError)
  })

  it('accepts exactly 256 KiB in random chunks', async () => {
    const p = new Uint8Array(MAX_FRAME).fill(5)
    const r = new FrameReader(streamOf(split(encodeFrame(p), rng(4))))
    expect((await r.read())!.length).toBe(MAX_FRAME)
  })

  it('honours a custom cap', async () => {
    const r = new FrameReader(streamOf([encodeFrame(new Uint8Array(10))]), 9)
    await expect(r.read()).rejects.toMatchObject({ kind: 'oversize' })
  })

  it('fails on truncation', async () => {
    const wire = encodeFrame(Uint8Array.of(1, 2, 3, 4))
    await expect(new FrameReader(streamOf([wire.slice(0, 3)])).read()).rejects.toMatchObject({ kind: 'truncated' })
    await expect(new FrameReader(streamOf([Uint8Array.of(0x80)])).read()).rejects.toMatchObject({ kind: 'truncated' })
    await expect(new FrameReader(streamOf([Uint8Array.of(1)])).readBytes(2)).rejects.toMatchObject({ kind: 'truncated' })
  })

  it('fails on a malformed length', async () => {
    const r = new FrameReader(streamOf([new Uint8Array(6).fill(0xff)]))
    await expect(r.read()).rejects.toMatchObject({ kind: 'malformed' })
  })

  it('is compatible with protobuf-es size-delimited streams', async () => {
    const msgs = [1, 2, 3].map((req) =>
      create(ServerMessageSchema, { req, msg: { case: 'pong', value: { clientTimeUs: BigInt(req * 1000) } } }),
    )
    const wire = concat(msgs.map((m) => encodeMessageFrame(ServerMessageSchema, m)))
    async function* chunks() {
      for (const c of split(wire, rng(7))) yield c
    }
    const got: number[] = []
    for await (const m of sizeDelimitedDecodeStream(ServerMessageSchema, chunks())) got.push(m.req)
    expect(got).toEqual([1, 2, 3])
  })

  it('writeFrame writes one chunk', async () => {
    const chunks: Uint8Array[] = []
    const w = new WritableStream<Uint8Array>({ write: (c) => void chunks.push(c) }).getWriter()
    await writeFrame(w, Uint8Array.of(9, 8))
    expect(chunks).toEqual([Uint8Array.of(2, 9, 8)])
  })
})
