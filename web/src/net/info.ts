// GET {address}/api/v1/info (docs/protocol.md section 1). Fetched before every
// connection attempt because the development QUIC certificate rotates.

import type { ClientError } from '../contracts/errors'

export const PROTOCOL_VERSION = 1

export type ServerBackend = 'go' | 'rust'

export function backendLabel(backend: unknown): string {
  if (backend === 'go') return 'Go'
  if (backend === 'rust') return 'Rust'
  return 'Unknown'
}

export interface ServerInfo {
  name: string
  version: string
  backend?: ServerBackend
  protocol: number
  /** WebTransport session URL (https://host:port/neo/v1). */
  url: string
  /** SHA-256 hashes of the QUIC certificates (current, next); empty with a CA cert. */
  certHashes: Uint8Array<ArrayBuffer>[]
  /** ms since epoch, when given. */
  certNotAfter?: number
  /**
   * The WebSocket relay (wss://host[:port]/neo/v1/ws), resolved against the
   * info URL; absent when the server has none (docs/protocol.md, "Relay").
   */
  relayUrl?: string
  passwordRequired: boolean
  maxUsers: number
  /** The web client build the server serves (absent without one). */
  ui?: string
}

/** A ClientError thrown by the net layer. */
export class NetError extends Error {
  readonly error: ClientError
  /** cause: the underlying error (e.g. the browser's WebTransportError), for diagnostics. */
  constructor(error: ClientError, cause?: unknown) {
    super(error.message, cause === undefined ? undefined : { cause })
    this.name = 'NetError'
    this.error = error
  }
}

/**
 * What an aborted connection attempt rejects with (a DOMException named
 * AbortError, like fetch): never a NetError, so it is not mistaken for the
 * server being unreachable.
 */
export function abortError(): Error {
  return new DOMException('The connection attempt was aborted.', 'AbortError')
}

export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError'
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
 * relay.url resolved against the info URL it came from, https→wss. The relay
 * is always on the page's TCP origin, so a relative path is the normal case.
 * Anything unusable is ignored (the client then dials QUIC only, as against
 * a server without a relay) rather than failing the whole connection.
 */
export function resolveRelayUrl(relay: unknown, base?: string): string | undefined {
  if (!isObj(relay) || typeof relay.url !== 'string' || relay.url === '') return undefined
  let u: URL
  try {
    u = base === undefined ? new URL(relay.url) : new URL(relay.url, base)
  } catch {
    return undefined
  }
  // TLS only: the relay carries the signed handshake, so a ws:/http: URL is
  // ignored (QUIC alone, as against a server without a relay).
  if (u.protocol === 'https:') u.protocol = 'wss:'
  if (u.protocol !== 'wss:') return undefined
  u.hash = ''
  return u.href
}

/**
 * Validate a parsed /api/v1/info body. Throws NetError (protocol-error, or
 * protocol-mismatch when the major version differs). base is the URL the
 * body was fetched from (relay.url is relative to it).
 */
export function parseInfo(body: unknown, base?: string): ServerInfo {
  if (!isObj(body)) throw malformed('not an object')
  const { name, version, backend, protocol, webtransport, relay, passwordRequired, maxUsers, ui } = body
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
  const relayUrl = resolveRelayUrl(relay, base)
  if (relayUrl !== undefined) out.relayUrl = relayUrl
  if (backend === 'go' || backend === 'rust') out.backend = backend
  // Informational: anything but a non-empty string is ignored, never fatal.
  if (typeof ui === 'string' && ui !== '') out.ui = ui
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
    const url = infoUrl(address)
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await f(url, { signal: ctl.signal, cache: 'no-store' })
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
    return parseInfo(body, url)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
