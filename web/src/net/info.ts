// GET {address}/api/v1/info (docs/protocol.md section 1). Fetched before every
// connection attempt because the development QUIC certificate rotates.

import type { ClientError } from '../contracts/errors'

export const PROTOCOL_VERSION = 1

export interface ServerInfo {
  name: string
  version: string
  protocol: number
  /** WebTransport session URL (https://host:port/neo/v1). */
  url: string
  /** SHA-256 hashes of the QUIC certificates (current, next); empty with a CA cert. */
  certHashes: Uint8Array<ArrayBuffer>[]
  /** ms since epoch, when given. */
  certNotAfter?: number
  passwordRequired: boolean
  maxUsers: number
}

/** A ClientError thrown by the net layer. */
export class NetError extends Error {
  readonly error: ClientError
  constructor(error: ClientError) {
    super(error.message)
    this.name = 'NetError'
    this.error = error
  }
}

/** Wrap anything thrown into a ClientError (fallback for unknown throws). */
export function toClientError(e: unknown, fallback: ClientError): ClientError {
  if (e instanceof NetError) return e.error
  return fallback
}

/** "host:port" (or a full http(s) URL) → the /api/v1/info URL. */
export function infoUrl(address: string): string {
  const a = address.trim().replace(/\/+$/, '')
  const base = /^https?:\/\//i.test(a) ? a : `https://${a}`
  return `${base}/api/v1/info`
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/

/** Strict standard base64 → bytes; null when malformed. */
export function decodeBase64(s: string): Uint8Array<ArrayBuffer> | null {
  if (s.length % 4 !== 0 || !B64.test(s)) return null
  let bin: string
  try {
    bin = atob(s)
  } catch {
    return null
  }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function malformed(why: string): NetError {
  return new NetError({
    code: 'protocol-error',
    message: `The server sent invalid connection info (${why}).`,
    retriable: true,
    field: 'address',
  })
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Validate a parsed /api/v1/info body. Throws NetError (protocol-error, or
 * protocol-mismatch when the major version differs).
 */
export function parseInfo(body: unknown): ServerInfo {
  if (!isObj(body)) throw malformed('not an object')
  const { name, version, protocol, webtransport, passwordRequired, maxUsers } = body
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) throw malformed('protocol')
  if (protocol !== PROTOCOL_VERSION) {
    throw new NetError({
      code: 'protocol-mismatch',
      message: `The server speaks protocol ${protocol}; this client speaks ${PROTOCOL_VERSION}.`,
      retriable: false,
      field: 'address',
    })
  }
  if (typeof name !== 'string') throw malformed('name')
  if (typeof version !== 'string') throw malformed('version')
  if (!isObj(webtransport)) throw malformed('webtransport')
  const { url, certHashes, certNotAfter } = webtransport
  if (typeof url !== 'string') throw malformed('webtransport.url')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw malformed('webtransport.url')
  }
  if (parsed.protocol !== 'https:') throw malformed('webtransport.url must be https')
  const hashes: Uint8Array<ArrayBuffer>[] = []
  if (certHashes !== undefined && certHashes !== null) {
    if (!Array.isArray(certHashes)) throw malformed('webtransport.certHashes')
    for (const h of certHashes) {
      const b = typeof h === 'string' ? decodeBase64(h) : null
      if (!b || b.length !== 32) throw malformed('webtransport.certHashes')
      hashes.push(b)
    }
  }
  const out: ServerInfo = {
    name,
    version,
    protocol,
    url,
    certHashes: hashes,
    passwordRequired: passwordRequired === true,
    maxUsers: typeof maxUsers === 'number' && maxUsers >= 0 ? maxUsers : 0,
  }
  if (passwordRequired !== undefined && typeof passwordRequired !== 'boolean') throw malformed('passwordRequired')
  if (maxUsers !== undefined && (typeof maxUsers !== 'number' || maxUsers < 0)) throw malformed('maxUsers')
  if (certNotAfter !== undefined && certNotAfter !== null && certNotAfter !== '') {
    const t = typeof certNotAfter === 'string' ? Date.parse(certNotAfter) : NaN
    if (Number.isNaN(t)) throw malformed('webtransport.certNotAfter')
    out.certNotAfter = t
  }
  return out
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; cache?: RequestCache }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

export interface FetchInfoOptions {
  fetch?: FetchLike
  signal?: AbortSignal
  /** Default 8000 ms. */
  timeoutMs?: number
}

/** Fetch and validate the server's connection info. Throws NetError. */
export async function fetchInfo(address: string, opts: FetchInfoOptions = {}): Promise<ServerInfo> {
  const f: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i))
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  opts.signal?.addEventListener('abort', onAbort)
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 8000)
  const unreachable = (detail: string) =>
    new NetError({ code: 'unreachable', message: `Could not reach the server (${detail}).`, retriable: true, field: 'address' })
  try {
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await f(infoUrl(address), { signal: ctl.signal, cache: 'no-store' })
    } catch {
      throw unreachable(ctl.signal.aborted ? 'timed out' : 'network error')
    }
    if (!res.ok) throw unreachable(`HTTP ${res.status}`)
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw malformed('not JSON')
    }
    return parseInfo(body)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
