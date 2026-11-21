import { beforeAll, describe, expect, it } from 'vitest'
import {
  bodyKey,
  deriveFrameKey,
  deriveWrapKey,
  frameAad,
  frameNonce,
  generateAgreementKey,
  importAgreementPublic,
  keyTranscript,
  MIN_BODY,
  openFrame,
  REPLAY_WINDOW,
  ReplayWindow,
  sealFrame,
  senderKeyAad,
  unwrapSenderKey,
  verifyAgreementKey,
  wrapSenderKey,
  type FrameMeta,
} from './crypto'
import { fingerprintOf, generateIdentity } from '../net/identity'

const subtle = crypto.subtle

interface Vectors {
  serverId: string
  identitySpki: string
  fingerprint: string
  keyTranscript: string
  signature: string
  sender: { session: number; dhPublic: string; dhJwk: JsonWebKey }
  recipient: { session: number; dhPublic: string; dhJwk: JsonWebKey }
  stream: number
  keyId: number
  senderKey: string
  wrapNonce: string
  senderKeyAad: string
  wrapped: string
  frames: {
    type: number
    terminator: boolean
    seq: number
    keyId: number
    counter: number
    opus: string
    pos?: number[]
    aad: string
    body: string
    sealedPos?: string
  }[]
}

const hex = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array((s.match(/../g) ?? []).map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const flip = (b: Uint8Array, i: number): Uint8Array<ArrayBuffer> => {
  const c = new Uint8Array(b)
  c[i]! ^= 1
  return c
}

const fs = (await import('node:fs' as string)) as { readFileSync(p: string | URL, e: string): string }
const V: Vectors = JSON.parse(fs.readFileSync(new URL('../../../server/internal/e2ee/testdata/vectors.json', import.meta.url), 'utf8')) as Vectors

async function privateOf(jwk: JsonWebKey): Promise<CryptoKey> {
  return subtle.importKey('jwk', { ...jwk, ext: false }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
}

describe('the Go vectors (server/internal/e2ee/testdata/vectors.json)', () => {
  it('builds the same key transcript and verifies the Go announcement', async () => {
    const spki = hex(V.identitySpki)
    expect(await fingerprintOf(spki)).toBe(V.fingerprint)
    expect(toHex(await keyTranscript(hex(V.serverId), spki, hex(V.sender.dhPublic)))).toBe(V.keyTranscript)
    const k = await verifyAgreementKey(
      { dhPublic: hex(V.sender.dhPublic), signature: hex(V.signature), identitySpki: spki },
      V.fingerprint,
      hex(V.serverId),
    )
    expect(k).not.toBeNull()
  })

  it('derives the same wrap key and frame key: wraps and seals byte for byte', async () => {
    const a = await privateOf(V.sender.dhJwk)
    const bPub = await importAgreementPublic(hex(V.recipient.dhPublic))
    const w = await deriveWrapKey(a, bPub, hex(V.sender.dhPublic), hex(V.recipient.dhPublic))
    expect(toHex(senderKeyAad(V.sender.session, V.recipient.session, V.stream, V.keyId))).toBe(V.senderKeyAad)
    const wrapped = await wrapSenderKey(w, hex(V.senderKey), V.sender.session, V.recipient.session, V.stream, V.keyId, hex(V.wrapNonce))
    expect(toHex(wrapped)).toBe(V.wrapped)

    // The recipient's side of the same pairwise key opens it.
    const b = await privateOf(V.recipient.dhJwk)
    const aPub = await importAgreementPublic(hex(V.sender.dhPublic))
    const wb = await deriveWrapKey(b, aPub, hex(V.sender.dhPublic), hex(V.recipient.dhPublic))
    const sk = await unwrapSenderKey(wb, hex(V.wrapped), V.sender.session, V.recipient.session, V.stream, V.keyId)
    expect(sk && toHex(sk)).toBe(V.senderKey)

    const fk = await deriveFrameKey(hex(V.senderKey), V.sender.session, V.stream, V.keyId)
    for (const f of V.frames) {
      const meta: FrameMeta = { type: f.type, terminator: f.terminator, sender: V.sender.session, seq: f.seq, keyId: f.keyId, counter: f.counter }
      expect(toHex(frameAad(meta.type, meta.terminator, meta.sender, meta.seq, meta.keyId, meta.counter))).toBe(f.aad)
      const pos = f.pos ? { x: f.pos[0]!, y: f.pos[1]!, z: f.pos[2]! } : undefined
      const s = await sealFrame(fk, meta, hex(f.opus), pos)
      expect(toHex(s.body)).toBe(f.body)
      expect(s.pos ? toHex(s.pos) : '').toBe(f.sealedPos ?? '')
      const o = await openFrame(fk, meta, hex(f.body), f.sealedPos ? hex(f.sealedPos) : undefined)
      expect(o && toHex(o.opus)).toBe(f.opus)
      if (pos) expect(o?.pos).toEqual(pos)
    }
  })
})

describe('agreement key announcements', () => {
  let spki: Uint8Array<ArrayBuffer>
  let fp: string
  let sign: (d: Uint8Array<ArrayBuffer>) => Promise<Uint8Array<ArrayBuffer>>
  const sid = new Uint8Array(16).fill(7)
  beforeAll(async () => {
    const id = await generateIdentity()
    spki = id.spki
    fp = await fingerprintOf(spki)
    sign = async (d) => new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, id.privateKey, d))
  })

  it('accepts a good one and refuses every substitution a server could make', async () => {
    const dh = await generateAgreementKey()
    const other = await generateAgreementKey()
    const sig = await sign(await keyTranscript(sid, spki, dh.publicRaw))
    const good = { dhPublic: dh.publicRaw, signature: sig, identitySpki: spki }
    expect(await verifyAgreementKey(good, fp, sid)).not.toBeNull()

    const otherId = await generateIdentity()
    const otherFp = await fingerprintOf(otherId.spki)
    const bad: [string, Parameters<typeof verifyAgreementKey>[0], string, Uint8Array][] = [
      ['another fingerprint in the roster', good, otherFp, sid],
      ['another server id', good, fp, new Uint8Array(16).fill(8)],
      ['another agreement key', { ...good, dhPublic: other.publicRaw }, fp, sid],
      ['another identity SPKI', { ...good, identitySpki: otherId.spki }, otherFp, sid],
      ['a flipped signature', { ...good, signature: flip(sig, 3) }, fp, sid],
      ['a short signature', { ...good, signature: sig.slice(0, 63) }, fp, sid],
      ['a compressed point', { ...good, dhPublic: flip(dh.publicRaw, 0) }, fp, sid],
      ['a point off the curve', { ...good, dhPublic: flip(dh.publicRaw, 64) }, fp, sid],
    ]
    for (const [name, k, f, s] of bad) {
      expect(await verifyAgreementKey(k, f, s), name).toBeNull()
    }
  })
})

describe('sender key wrapping', () => {
  it('round-trips and refuses whatever a relaying server could change', async () => {
    const a = await generateAgreementKey()
    const b = await generateAgreementKey()
    const c = await generateAgreementKey()
    const pub = (k: { publicRaw: Uint8Array<ArrayBuffer> }) => importAgreementPublic(k.publicRaw)
    const wAB = await deriveWrapKey(a.privateKey, await pub(b), a.publicRaw, b.publicRaw)
    const wAB_b = await deriveWrapKey(b.privateKey, await pub(a), a.publicRaw, b.publicRaw)
    const wCB = await deriveWrapKey(c.privateKey, await pub(b), c.publicRaw, b.publicRaw)
    const wBA_b = await deriveWrapKey(b.privateKey, await pub(a), b.publicRaw, a.publicRaw)
    const sk = crypto.getRandomValues(new Uint8Array(32))
    const wrapped = await wrapSenderKey(wAB, sk, 1, 2, 0, 9)
    expect(toHex((await unwrapSenderKey(wAB_b, wrapped, 1, 2, 0, 9))!)).toBe(toHex(sk))

    expect(await unwrapSenderKey(wAB_b, wrapped, 3, 2, 0, 9), 'claimed sender').toBeNull()
    expect(await unwrapSenderKey(wAB_b, wrapped, 1, 3, 0, 9), 'recipient').toBeNull()
    expect(await unwrapSenderKey(wAB_b, wrapped, 1, 2, 1, 9), 'stream').toBeNull()
    expect(await unwrapSenderKey(wAB_b, wrapped, 1, 2, 0, 10), 'key id').toBeNull()
    expect(await unwrapSenderKey(wAB_b, flip(wrapped, 0), 1, 2, 0, 9), 'nonce').toBeNull()
    expect(await unwrapSenderKey(wAB_b, flip(wrapped, 30), 1, 2, 0, 9), 'ciphertext').toBeNull()
    expect(await unwrapSenderKey(wAB_b, wrapped.slice(0, 59), 1, 2, 0, 9), 'truncated').toBeNull()
    expect(await unwrapSenderKey(wBA_b, wrapped, 1, 2, 0, 9), 'the other direction').toBeNull()
    // A third party (or the server with a key of its own) wraps and labels it as a's.
    const forged = await wrapSenderKey(wCB, sk, 1, 2, 0, 9)
    expect(await unwrapSenderKey(wAB_b, forged, 1, 2, 0, 9), 'forged by c').toBeNull()
  })
})

describe('frames', () => {
  const sk = new Uint8Array(32).fill(3)
  const opus = new Uint8Array([31 << 3, 9, 8, 7, 6])
  const meta: FrameMeta = { type: 0, terminator: false, sender: 4, seq: 100, keyId: 2, counter: 77 }

  it('round-trips with a position, and opens with the position stripped', async () => {
    const fk = await deriveFrameKey(sk, 4, 0, 2)
    const s = await sealFrame(fk, meta, opus, { x: 1, y: 2, z: 3 })
    expect(s.body.length).toBe(8 + opus.length + 16)
    expect(s.pos!.length).toBe(28)
    expect(bodyKey(s.body)).toEqual({ keyId: 2, counter: 77 })
    const o = await openFrame(fk, meta, s.body, s.pos)
    expect(toHex(o!.opus)).toBe(toHex(opus))
    expect(o!.pos).toEqual({ x: 1, y: 2, z: 3 })
    expect((await openFrame(fk, meta, s.body))?.pos).toBeUndefined()
  })

  it('a position that fails before the body finishes is no unhandled rejection', async () => {
    const fk = await deriveFrameKey(sk, 4, 0, 2)
    const s = await sealFrame(fk, meta, opus, { x: 1, y: 2, z: 3 })
    // The body's decrypt resolves late; the position's rejects at once (a
    // tampered position on a loaded machine, where the body takes longer).
    const real = crypto.subtle
    let calls = 0
    const subtle = {
      decrypt: (alg: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) =>
        calls++ === 0
          ? new Promise<ArrayBuffer>((ok, fail) => setTimeout(() => real.decrypt(alg, key, data).then(ok, fail), 30))
          : Promise.reject(new Error('bad decrypt')),
    } as unknown as SubtleCrypto
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    type Proc = { on(ev: string, f: (e: unknown) => void): void; off(ev: string, f: (e: unknown) => void): void }
    const proc = (globalThis as unknown as { process: Proc }).process
    proc.on('unhandledRejection', onUnhandled)
    try {
      expect(await openFrame(fk, meta, s.body, s.pos, subtle)).toBeNull()
      await new Promise((r) => setTimeout(r, 10))
    } finally {
      proc.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })

  it('refuses tampering with anything bound', async () => {
    const fk = await deriveFrameKey(sk, 4, 0, 2)
    const s = await sealFrame(fk, meta, opus, { x: 1, y: 2, z: 3 })
    const otherSender = await deriveFrameKey(sk, 5, 0, 2)
    const otherStream = await deriveFrameKey(sk, 4, 1, 2)
    const otherKeyId = await deriveFrameKey(sk, 4, 0, 3)
    const cases: [string, Promise<unknown>][] = [
      ['another sender derivation', openFrame(otherSender, meta, s.body)],
      ['another stream derivation', openFrame(otherStream, meta, s.body)],
      ['another key id derivation', openFrame(otherKeyId, meta, s.body)],
      ['sender', openFrame(fk, { ...meta, sender: 5 }, s.body)],
      ['seq', openFrame(fk, { ...meta, seq: 102 }, s.body)],
      ['terminator', openFrame(fk, { ...meta, terminator: true }, s.body)],
      ['type', openFrame(fk, { ...meta, type: 2 }, s.body)],
      ['key id field', openFrame(fk, meta, flip(s.body, 3))],
      ['counter field', openFrame(fk, meta, flip(s.body, 7))],
      ['ciphertext', openFrame(fk, meta, flip(s.body, 9))],
      ['tag', openFrame(fk, meta, flip(s.body, s.body.length - 1))],
      ['position', openFrame(fk, meta, s.body, flip(s.pos!, 2))],
      ['short body', openFrame(fk, meta, s.body.slice(0, MIN_BODY - 1))],
    ]
    for (const [name, p] of cases) expect(await p, name).toBeNull()
  })

  it('never reuses a nonce, even for the two copies of a terminator', async () => {
    const seen = new Set<string>()
    for (const keyId of [1, 2, 0x80000000]) {
      for (let c = 0; c < 300; c++) {
        for (const d of [0, 1]) {
          const n = toHex(frameNonce(d, keyId, c))
          expect(seen.has(n)).toBe(false)
          seen.add(n)
        }
      }
    }
    const fk = await deriveFrameKey(sk, 4, 0, 2)
    const t = { ...meta, terminator: true }
    const a = await sealFrame(fk, { ...t, counter: 5 }, new Uint8Array(0))
    const b = await sealFrame(fk, { ...t, counter: 6 }, new Uint8Array(0))
    expect(a.body.length).toBe(MIN_BODY)
    expect(toHex(a.body)).not.toBe(toHex(b.body))
  })

  it('refuses a counter outside u32', async () => {
    const fk = await deriveFrameKey(sk, 4, 0, 2)
    await expect(sealFrame(fk, { ...meta, counter: 2 ** 32 }, opus)).rejects.toThrow(RangeError)
  })
})

describe('ReplayWindow', () => {
  const take = (r: ReplayWindow, c: number) => {
    if (!r.check(c)) return false
    r.accept(c)
    return true
  }

  it('drops replays and frames too old, takes reordering', () => {
    const r = new ReplayWindow()
    expect([5, 6, 8].map((c) => take(r, c))).toEqual([true, true, true])
    expect(take(r, 6)).toBe(false)
    expect(take(r, 7)).toBe(true)
    expect(take(r, 7)).toBe(false)
    const top = 8 + REPLAY_WINDOW + 99
    expect(take(r, top)).toBe(true)
    expect(take(r, top - REPLAY_WINDOW)).toBe(false)
    expect(take(r, top - REPLAY_WINDOW + 1)).toBe(true)
    expect(take(r, top - REPLAY_WINDOW + 1)).toBe(false)
  })

  it('agrees with a set across word boundaries and big counters', () => {
    const r = new ReplayWindow()
    const base = 0xfffff000
    for (let c = 0; c < 1000; c += 3) r.accept(base + c)
    for (let c = 1000 - REPLAY_WINDOW; c < 1000; c++) expect(r.check(base + c)).toBe(c % 3 !== 0)
  })

  it('check alone records nothing', () => {
    const r = new ReplayWindow()
    expect(r.check(1) && r.check(1)).toBe(true)
  })
})
