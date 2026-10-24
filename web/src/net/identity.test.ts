import { describe, expect, it } from 'vitest'
import {
  TRANSCRIPT_PREFIX,
  authTranscript,
  authorityOf,
  fingerprintOf,
  formatFingerprint,
  fromHex,
  indexedDbStore,
  loadBrowserIdentity,
  loadIdentity,
  memoryStore,
  signAuth,
  toHex,
  verifySignature,
} from './identity'

// ---- a tiny fake IndexedDB (just what indexedDbStore uses) ----

type Handler = (() => void) | null

class FakeRequest<T> {
  result!: T
  error: unknown = null
  onsuccess: Handler = null
  onerror: Handler = null
  onupgradeneeded: Handler = null
}

class FakeDb {
  readonly stores = new Map<string, Map<string, unknown>>()
  objectStoreNames = { contains: (n: string) => this.stores.has(n) }
  createObjectStore(n: string) {
    this.stores.set(n, new Map())
  }
  close() {}
  transaction(name: string) {
    const store = this.stores.get(name)!
    const tx = { oncomplete: null as Handler, onerror: null as Handler, onabort: null as Handler, error: null, objectStore: () => os }
    const done = <T>(r: FakeRequest<T>, v: T) => {
      setTimeout(() => {
        // Structured clone, as IndexedDB would (CryptoKey is cloneable in Node too).
        r.result = v === undefined ? v : structuredClone(v)
        r.onsuccess?.()
        setTimeout(() => tx.oncomplete?.(), 0)
      }, 0)
      return r
    }
    const os = {
      get: (k: string) => done(new FakeRequest<unknown>(), store.get(k)),
      put: (v: unknown, k: string) => {
        store.set(k, structuredClone(v))
        return done(new FakeRequest<string>(), k)
      },
      add: (v: unknown, k: string) => {
        if (!store.has(k)) {
          store.set(k, structuredClone(v))
          return done(new FakeRequest<string>(), k)
        }
        const r = new FakeRequest<string>()
        setTimeout(() => {
          r.error = Object.assign(new Error('Key already exists in the object store.'), { name: 'ConstraintError' })
          tx.error = r.error as never
          r.onerror?.()
          setTimeout(() => tx.onabort?.(), 0)
        }, 0)
        return r
      },
    }
    return tx
  }
}

class FakeIdb {
  readonly dbs = new Map<string, FakeDb>()
  open(name: string) {
    const r = new FakeRequest<FakeDb>()
    setTimeout(() => {
      let db = this.dbs.get(name)
      const fresh = !db
      if (!db) {
        db = new FakeDb()
        this.dbs.set(name, db)
      }
      r.result = db
      if (fresh) r.onupgradeneeded?.()
      r.onsuccess?.()
    }, 0)
    return r
  }
}

const challenge = new Uint8Array(32).fill(0xaa)
const serverId = new Uint8Array(16).fill(0xbb)

describe('identity', () => {
  it('formats a fingerprint as colon-separated uppercase byte pairs', async () => {
    expect(formatFingerprint('7c1e94a0')).toBe('7C:1E:94:A0')
    const fp = await fingerprintOf(new Uint8Array([1, 2, 3]))
    const shown = formatFingerprint(fp)
    expect(shown.split(':')).toHaveLength(32)
    expect(shown.replaceAll(':', '').toLowerCase()).toBe(fp)
    expect(formatFingerprint('')).toBe('')
    expect(formatFingerprint('abc')).toBe('abc')
    expect(formatFingerprint('zz')).toBe('zz')
  })

  it('builds the documented transcript', () => {
    expect(TRANSCRIPT_PREFIX.length).toBe(18)
    const t = authTranscript('h:1', challenge, serverId)
    expect(toHex(t)).toBe('6d756d626c652d6e656f2f312061757468' + '00' + '03' + '683a31' + 'aa'.repeat(32) + 'bb'.repeat(16))
    expect(() => authTranscript('h:1', new Uint8Array(31), serverId)).toThrow(RangeError)
    expect(() => authTranscript('h:1', challenge, new Uint8Array(17))).toThrow(RangeError)
  })

  it('takes the authority from the URL as dialled', () => {
    expect(authorityOf('https://192.168.1.10:8443/neo/v1')).toBe('192.168.1.10:8443')
    expect(authorityOf('https://Example.COM/neo/v1')).toBe('example.com')
  })

  it('creates once, persists, and signs P1363 that verifies', async () => {
    const idb = new FakeIdb()
    let persisted = 0
    const opts = {
      store: indexedDbStore(idb as unknown as IDBFactory),
      persist: async () => void persisted++,
      now: () => 1234,
    }
    const a = await loadIdentity(opts)
    const b = await loadIdentity(opts)
    expect(persisted).toBe(1)
    expect(b.fingerprint).toBe(a.fingerprint)
    expect(a.created).toBe(1234)
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(a.fingerprint).toBe(await fingerprintOf(a.spki))
    expect(idb.dbs.get('mumble-neo')?.stores.get('identity')?.has('default')).toBe(true)

    const sig = await signAuth(b, 'h:1', challenge, serverId)
    expect(sig.length).toBe(64)
    const t = authTranscript('h:1', challenge, serverId)
    expect(await verifySignature(a.spki, t, sig)).toBe(true)
    expect(await verifySignature(a.spki, authTranscript('h:2', challenge, serverId), sig)).toBe(false)
  })

  it('two tabs creating at once end up with the same identity', async () => {
    const idb = new FakeIdb()
    const opts = { store: indexedDbStore(idb as unknown as IDBFactory), persist: async () => undefined }
    const [a, b] = await Promise.all([loadIdentity(opts), loadIdentity(opts)])
    expect(b.fingerprint).toBe(a.fingerprint)
    const c = await loadIdentity(opts)
    expect(c.fingerprint).toBe(a.fingerprint)
  })

  it('falls back to a temporary in-memory identity without IndexedDB', async () => {
    const broken = {
      open() {
        throw Object.assign(new Error('The user denied permission to access the database.'), { name: 'SecurityError' })
      },
    } as unknown as IDBFactory
    const id = await loadBrowserIdentity({ factory: broken, persist: async () => undefined })
    expect(id.temporary).toBe(true)
    expect(id.fingerprint).toMatch(/^[0-9a-f]{64}$/)

    const kept = await loadBrowserIdentity({ factory: new FakeIdb() as unknown as IDBFactory, persist: async () => undefined })
    expect(kept.temporary).toBe(false)
  })

  it('keeps the private key non-extractable', async () => {
    const store = memoryStore()
    await loadIdentity({ store, persist: async () => undefined })
    const s = (await store.get())!
    expect(s.privateKey.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('pkcs8', s.privateKey)).rejects.toBeDefined()
  })

  it('verifies the committed cross-language vector (testdata/identity-vector.json)', async () => {
    const fs = (await import('node:fs' as string)) as {
      readFileSync(p: string, e: string): string
      writeFileSync(p: string, d: string): void
      existsSync(p: string): boolean
    }
    const path = new URL('./testdata/identity-vector.json', import.meta.url).pathname
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
    if (env.NEO_WRITE_VECTOR === '1' || !fs.existsSync(path)) {
      // Regenerate with: NEO_WRITE_VECTOR=1 npx vitest run src/net/identity.test.ts
      const id = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
      const authority = '192.168.1.10:8443'
      const ch = Uint8Array.from({ length: 32 }, (_, i) => i)
      const sid = Uint8Array.from({ length: 16 }, (_, i) => 0xf0 + i)
      const transcript = authTranscript(authority, ch, sid)
      const vector = {
        comment:
          'Produced by web/src/net/identity.ts (WebCrypto ECDSA P-256/SHA-256). signature is IEEE P1363 r||s; ' +
          'fingerprint is lowercase hex SHA-256(spki). Verify transcript == prefix||uvarint(len)||authority||challenge||server_id.',
        authority,
        challenge: toHex(ch),
        server_id: toHex(sid),
        transcript: toHex(transcript),
        spki: toHex(id.spki),
        fingerprint: id.fingerprint,
        signature: toHex(await id.sign(transcript)),
      }
      fs.writeFileSync(path, JSON.stringify(vector, null, 2) + '\n')
    }
    const v = JSON.parse(fs.readFileSync(path, 'utf8')) as Record<string, string>
    const transcript = authTranscript(v.authority!, fromHex(v.challenge!), fromHex(v.server_id!))
    expect(toHex(transcript)).toBe(v.transcript)
    const spki = fromHex(v.spki!)
    expect(await fingerprintOf(spki)).toBe(v.fingerprint)
    const sig = fromHex(v.signature!)
    expect(sig.length).toBe(64)
    expect(await verifySignature(spki, transcript, sig)).toBe(true)
  })
})
