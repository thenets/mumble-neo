// The browser identity: an ECDSA P-256 key pair whose private half never
// leaves WebCrypto (non-extractable), kept in IndexedDB 'mumble-neo' / store
// 'identity' / key 'default'. Authenticate signs the transcript of
// docs/protocol.md section 3; the signature is IEEE P1363 r||s (64 bytes).

import { encodeUvarint } from './varint'

export const IDB_NAME = 'mumble-neo'
export const IDB_STORE = 'identity'
export const IDB_KEY = 'default'

/** "mumble-neo/1 auth\0" (18 bytes). */
export const TRANSCRIPT_PREFIX: Uint8Array<ArrayBuffer> = new TextEncoder().encode('mumble-neo/1 auth\0')
export const CHALLENGE_BYTES = 32
export const SERVER_ID_BYTES = 16
export const SIGNATURE_BYTES = 64

const ALG_GEN: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' }
const ALG_SIGN: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' }

/** What is persisted (CryptoKeys are structured-cloneable into IndexedDB). */
export interface StoredIdentity {
  privateKey: CryptoKey
  publicKey: CryptoKey
  /** DER SubjectPublicKeyInfo. */
  spki: Uint8Array<ArrayBuffer>
  /** ms since epoch. */
  created: number
}

export interface IdentityStore {
  get(): Promise<StoredIdentity | undefined>
  put(id: StoredIdentity): Promise<void>
  /**
   * Store id unless one is stored already, atomically; resolve with whichever
   * is stored afterwards (another tab may have won the race).
   */
  add?(id: StoredIdentity): Promise<StoredIdentity>
}

export interface Identity {
  readonly spki: Uint8Array<ArrayBuffer>
  /** Lowercase hex SHA-256 of spki. */
  readonly fingerprint: string
  readonly created: number
  /** Kept in memory only (no IndexedDB): gone when the page closes. */
  readonly temporary?: boolean
  /** ECDSA P-256 / SHA-256, P1363 r||s. */
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>
}

/**
 * transcript = "mumble-neo/1 auth\0" || uvarint(len(authority)) || authority
 *              || challenge(32) || server_id(16)
 */
export function authTranscript(
  authority: string,
  challenge: Uint8Array,
  serverId: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (challenge.length !== CHALLENGE_BYTES) throw new RangeError(`challenge must be ${CHALLENGE_BYTES} bytes`)
  if (serverId.length !== SERVER_ID_BYTES) throw new RangeError(`server_id must be ${SERVER_ID_BYTES} bytes`)
  const auth = new TextEncoder().encode(authority)
  const len = encodeUvarint(auth.length)
  const out = new Uint8Array(TRANSCRIPT_PREFIX.length + len.length + auth.length + challenge.length + serverId.length)
  let off = 0
  for (const part of [TRANSCRIPT_PREFIX, len, auth, challenge, serverId]) {
    out.set(part, off)
    off += part.length
  }
  return out
}

/** The authority a client signs: the dialled URL's host[:port]. */
export function authorityOf(url: string): string {
  return new URL(url).host
}

export function toHex(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0')
  return s
}

export function fromHex(s: string): Uint8Array<ArrayBuffer> {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new Error('invalid hex')
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Lowercase hex SHA-256 of the SPKI. */
export async function fingerprintOf(spki: Uint8Array<ArrayBuffer>, subtle: SubtleCrypto = crypto.subtle): Promise<string> {
  return toHex(new Uint8Array(await subtle.digest('SHA-256', spki)))
}

/**
 * A fingerprint for people to read and compare: the SHA-256 hex in
 * uppercase byte pairs joined by colons ("7C:1E:94:…"). Anything that is not
 * an even-length hex string comes back unchanged.
 */
export function formatFingerprint(hex: string): string {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return hex
  return hex.toUpperCase().match(/../g)!.join(':')
}

/** Verify a P1363 signature over data with an SPKI public key. */
export async function verifySignature(
  spki: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<boolean> {
  const key = await subtle.importKey('spki', spki, ALG_GEN, true, ['verify'])
  return subtle.verify(ALG_SIGN, key, signature, data)
}

/** Generate a fresh, non-extractable key pair. */
export async function generateIdentity(subtle: SubtleCrypto = crypto.subtle, now = Date.now()): Promise<StoredIdentity> {
  const pair = await subtle.generateKey(ALG_GEN, false, ['sign', 'verify'])
  const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey))
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, spki, created: now }
}

async function wrap(stored: StoredIdentity, subtle: SubtleCrypto, temporary = false): Promise<Identity> {
  const fingerprint = await fingerprintOf(stored.spki, subtle)
  return {
    spki: stored.spki,
    fingerprint,
    created: stored.created,
    temporary,
    async sign(data) {
      const sig = new Uint8Array(await subtle.sign(ALG_SIGN, stored.privateKey, data))
      if (sig.length !== SIGNATURE_BYTES) throw new Error(`unexpected signature length ${sig.length}`)
      return sig
    },
  }
}

export interface LoadIdentityOptions {
  store?: IdentityStore
  subtle?: SubtleCrypto
  /** Called once when a new identity is created (default: navigator.storage.persist()). */
  persist?: () => Promise<unknown>
  now?: () => number
  /** Mark the identity temporary (an in-memory store). */
  temporary?: boolean
}

function defaultPersist(): Promise<unknown> {
  // persist() is Window-only in the spec but Chromium exposes it to workers;
  // probe instead of relying on the lib types.
  const storage = (globalThis as { navigator?: { storage?: { persist?: () => Promise<boolean> } } }).navigator?.storage
  return storage?.persist ? storage.persist().catch(() => false) : Promise.resolve(false)
}

/** Load the stored identity, creating and storing one on first use. */
export async function loadIdentity(opts: LoadIdentityOptions = {}): Promise<Identity> {
  const subtle = opts.subtle ?? crypto.subtle
  const store = opts.store ?? indexedDbStore()
  let stored = await store.get()
  if (!stored || !isUsable(stored)) {
    await (opts.persist ?? defaultPersist)()
    const fresh = await generateIdentity(subtle, (opts.now ?? Date.now)())
    if (!stored && store.add) {
      // Two tabs may both find none: the first add wins and both use it.
      stored = await store.add(fresh)
      if (!isUsable(stored)) throw new Error('identity store holds an unusable identity')
    } else {
      await store.put(fresh)
      stored = fresh
    }
  }
  return wrap(stored, subtle, opts.temporary)
}

/**
 * The browser's identity from IndexedDB; when IndexedDB is unavailable
 * (some private modes, storage blocked) a temporary in-memory one, flagged
 * so the UI can say it will not survive a reload.
 */
export async function loadBrowserIdentity(opts: Omit<LoadIdentityOptions, 'store' | 'temporary'> & { factory?: IDBFactory } = {}): Promise<Identity> {
  const { factory, ...rest } = opts
  try {
    return await loadIdentity({ ...rest, store: indexedDbStore(factory) })
  } catch (e) {
    console.warn('mumble-neo: no IndexedDB, using a temporary identity', e)
    return loadIdentity({ ...rest, store: memoryStore(), temporary: true })
  }
}

function isUsable(s: StoredIdentity): boolean {
  return !!s.privateKey && !!s.publicKey && s.spki instanceof Uint8Array && s.spki.length > 0
}

/** Sign the handshake transcript. */
export async function signAuth(
  id: Identity,
  authority: string,
  challenge: Uint8Array,
  serverId: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return id.sign(authTranscript(authority, challenge, serverId))
}

/** In-memory store (tests, private mode fallback). */
export function memoryStore(initial?: StoredIdentity): IdentityStore {
  let v = initial
  return {
    get: async () => v,
    put: async (id) => {
      v = id
    },
    add: async (id) => {
      v ??= id
      return v
    },
  }
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

/** The IndexedDB store; factory injectable for tests. */
export function indexedDbStore(factory?: IDBFactory): IdentityStore {
  const open = (): Promise<IDBDatabase> => {
    const f = factory ?? indexedDB
    const r = f.open(IDB_NAME, 1)
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(IDB_STORE)) r.result.createObjectStore(IDB_STORE)
    }
    return req(r)
  }
  const withStore = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open()
    try {
      const tx = db.transaction(IDB_STORE, mode)
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
      done.catch(() => undefined) // a failed request rejects first; this one is then moot
      const out = await req(f(tx.objectStore(IDB_STORE)))
      await done
      return out
    } finally {
      db.close()
    }
  }
  return {
    get: () => withStore('readonly', (s) => s.get(IDB_KEY) as IDBRequest<StoredIdentity | undefined>),
    put: async (id) => {
      await withStore('readwrite', (s) => s.put(id, IDB_KEY))
    },
    add: async (id) => {
      try {
        await withStore('readwrite', (s) => s.add(id, IDB_KEY))
        return id
      } catch (e) {
        if ((e as { name?: string } | null)?.name !== 'ConstraintError') throw e
        // Another tab stored one first: use theirs.
        const won = await withStore('readonly', (s) => s.get(IDB_KEY) as IDBRequest<StoredIdentity | undefined>)
        if (!won) throw e
        return won
      }
    },
  }
}
