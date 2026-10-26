import type { OpenInput, Opened, SealInput } from './e2ee'
import { FakeE2eeServer, type FakePeer } from './fakeServer'

// Shared by the e2ee*.test.ts files (split so vitest runs them side by side).

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A 20 ms CELT packet carrying a marker. */
export const opus = (n: number): Uint8Array<ArrayBuffer> => new Uint8Array([31 << 3, n & 0xff, 0xaa, 0xbb])

export const frame = (seq: number, o: Partial<SealInput> = {}): SealInput => ({ type: 0, seq, terminator: false, opus: opus(seq), ...o })

export async function talk(from: FakePeer, stream: number, seq: number, o: Partial<SealInput> = {}) {
  const s = await from.e2ee.seal(stream, frame(seq, o))
  if (!s) throw new Error('seal refused')
  return s
}

export const recv = (to: FakePeer, from: FakePeer, s: { body: Uint8Array; pos?: Uint8Array }, seq: number, o: Partial<OpenInput> = {}): Promise<Opened | null> =>
  to.e2ee.open({ type: 0, context: 0, sender: from.session, seq, terminator: false, body: s.body, ...(s.pos ? { pos: s.pos } : {}), ...o })

export async function world(n = 3, opts = {}) {
  const srv = new FakeE2eeServer({ minRekeyMs: 0, holdMs: 300, requestAfterMs: 50, retryMs: 50, ...opts })
  const names = ['alice', 'bob', 'carol', 'dave', 'erin']
  const peers: FakePeer[] = []
  for (let i = 0; i < n; i++) peers.push(await srv.add(i + 1, names[i]!, 1))
  srv.syncAll()
  await sleep(20) // agreement keys verified
  return { srv, peers }
}
