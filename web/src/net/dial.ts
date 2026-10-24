// Which path a connection attempt takes: QUIC first, the WebSocket relay as
// the fallback, "happy eyeballs" style.
//
//   - WebTransport starts at once. If it fails, or is not ready after
//     RELAY_DELAY_MS, the relay starts alongside it.
//   - Whichever is ready first is used and the other is closed; QUIC wins a
//     tie (both ready within one task).
//   - No WebTransport in this browser: the relay alone. No relay advertised
//     (an older server): QUIC alone, exactly as before the relay existed.
//   - Both failed: one retriable error that says both were tried, never the
//     QUIC-only message (UDP being blocked is the case the relay is for).
//   - A relay session carries fallbackReason: why it is not on QUIC (the QUIC
//     error, QUIC not ready in time, no WebTransport, or forced), for the
//     diagnostics bar and the connection card's tooltip.
//   - Aborted (signal): rejects with an AbortError at once, starts nothing
//     more, and closes whatever still connects.
//
// Stateless: every (re)connect tries QUIC again first, so a network that
// regains UDP goes back to QUIC on the next reconnect.

import type { TransportPath } from '../contracts/engine'
import { NetError, abortError, type ServerInfo } from './info'
import { openRelay } from './relay'
import { openSession, type Transport } from './transport'

/** How long QUIC gets on its own before the relay joins the race. */
export const RELAY_DELAY_MS = 2500

export const BOTH_FAILED = 'Could not reach the server over QUIC or the relay.'

export type PathDialer = (info: ServerInfo, signal: AbortSignal) => Promise<Transport>

export interface DialOptions {
  signal?: AbortSignal
  /** Dial only this path (debug: ?transport=quic|relay). */
  only?: TransportPath
  /** Overrides (tests). */
  quic?: PathDialer
  relay?: PathDialer
  /** Default: whether this global scope has WebTransport. */
  hasWebTransport?: boolean
  relayDelayMs?: number
}

const defaultQuic: PathDialer = (info, signal) => openSession(info, { signal })
const defaultRelay: PathDialer = (info, signal) => openRelay(info, { signal })

/** Open a transport for info over the best path that works. Throws NetError. */
export function dialServer(info: ServerInfo, opts: DialOptions = {}): Promise<Transport> {
  const quic = opts.quic ?? defaultQuic
  const relay = opts.relay ?? defaultRelay
  const outer = opts.signal ?? new AbortController().signal
  const hasWT = opts.hasWebTransport ?? typeof (globalThis as { WebTransport?: unknown }).WebTransport === 'function'
  const hasRelay = info.relayUrl !== undefined
  if (outer.aborted) return Promise.reject(abortError())
  if (opts.only === 'relay' || (opts.only !== 'quic' && !hasWT && hasRelay)) {
    const why = opts.only === 'relay' ? 'The relay was forced (?transport=relay).' : 'This browser has no WebTransport.'
    return relay(info, outer).then((t) => withReason(t, why))
  }
  if (opts.only === 'quic' || !hasRelay) return quic(info, outer)

  return new Promise<Transport>((resolve, reject) => {
    const qCtl = new AbortController()
    const rCtl = new AbortController()
    let settled = false
    let quicFailed = false
    let relayFailed = false
    let relayStarted = false
    let relayReady: Transport | null = null
    let relayTimer: ReturnType<typeof setTimeout> | undefined
    let tieTimer: ReturnType<typeof setTimeout> | undefined
    const delayMs = opts.relayDelayMs ?? RELAY_DELAY_MS
    // Why the relay is in the race; replaced by the QUIC error if one comes first.
    let quicWhy = `QUIC (${info.url}) was not ready after ${delayMs / 1000} s.`

    const onAbort = () => {
      if (settled) return
      finish()
      qCtl.abort()
      rCtl.abort()
      reject(abortError())
    }
    outer.addEventListener('abort', onAbort)

    const finish = () => {
      settled = true
      clearTimeout(relayTimer)
      clearTimeout(tieTimer)
      outer.removeEventListener('abort', onAbort)
    }
    const win = (t: Transport, loser: AbortController) => {
      finish()
      loser.abort()
      resolve(t)
    }
    const bothFailed = () => {
      finish()
      reject(new NetError({ code: 'unreachable', message: BOTH_FAILED, retriable: true, field: 'address' }))
    }

    const startRelay = () => {
      if (relayStarted || settled) return
      relayStarted = true
      clearTimeout(relayTimer)
      relay(info, rCtl.signal).then(
        (t) => {
          if (settled) {
            t.close(0, '')
            return
          }
          // Give a QUIC session that is ready in the same instant the win.
          relayReady = t
          tieTimer = setTimeout(() => {
            if (!settled) win(withReason(t, quicWhy), qCtl)
          }, 0)
        },
        () => {
          relayFailed = true
          if (!settled && quicFailed) bothFailed()
        },
      )
    }
    relayTimer = setTimeout(startRelay, delayMs)

    quic(info, qCtl.signal).then(
      (t) => {
        if (settled) {
          t.close(0, '')
          return
        }
        const r = relayReady
        win(t, rCtl)
        r?.close(0, '')
      },
      (e: unknown) => {
        quicFailed = true
        if (settled) return
        quicWhy = `QUIC to ${info.url} failed: ${quicCause(e)}`
        if (relayFailed) bothFailed()
        else startRelay()
      },
    )
  })
}

function withReason(t: Transport, why: string): Transport {
  t.fallbackReason = why
  return t
}

/**
 * What went wrong with QUIC, for fallbackReason: the browser's own error when
 * openSession kept it (never the QUIC-only message, which the relay exists to
 * spare the user), else the error's message.
 */
function quicCause(e: unknown): string {
  if (e instanceof Error) {
    const c = e.cause
    if (c !== undefined) return String(c)
    return e.message || e.name
  }
  return String(e)
}
