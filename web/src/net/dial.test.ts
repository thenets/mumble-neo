import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOTH_FAILED, RELAY_DELAY_MS, dialServer, type DialOptions } from './dial'
import { NetError, type ServerInfo } from './info'
import type { Transport } from './transport'

const INFO: ServerInfo = {
  name: 'n',
  version: 'v',
  protocol: 1,
  url: 'https://192.168.1.10:8443/neo/v1',
  certHashes: [],
  passwordRequired: false,
  maxUsers: 0,
  relayUrl: 'wss://relay.test/neo/v1/ws',
}

const QUIC_ERROR = 'Could not open the QUIC connection: UDP may be blocked or the server is down.'

/** One path attempt the test resolves or rejects by hand. */
interface Attempt {
  signal: AbortSignal
  t: Transport & { closes: number }
  ok(): void
  fail(message?: string): void
  reject(e: unknown): void
}

function fakeTransport(path: 'quic' | 'relay'): Transport & { closes: number } {
  const t = { path, closes: 0, close: () => void t.closes++ }
  return t as unknown as Transport & { closes: number }
}

/** Dialers that record each attempt. */
function paths() {
  const quic: Attempt[] = []
  const relay: Attempt[] = []
  const make = (list: Attempt[], path: 'quic' | 'relay') => (_info: ServerInfo, signal: AbortSignal) =>
    new Promise<Transport>((resolve, reject) => {
      const t = fakeTransport(path)
      list.push({
        signal,
        t,
        ok: () => resolve(t),
        fail: (message = path === 'quic' ? QUIC_ERROR : 'relay down') =>
          reject(new NetError({ code: 'unreachable', message, retriable: true, field: 'address' })),
        reject,
      })
    })
  const opts: DialOptions = { quic: make(quic, 'quic'), relay: make(relay, 'relay'), hasWebTransport: true }
  return { quic, relay, opts }
}

/** Settle a dial and say how it ended. */
function outcome(p: Promise<Transport>) {
  const o: { t?: Transport; err?: NetError; done: boolean } = { done: false }
  p.then(
    (t) => Object.assign(o, { t, done: true }),
    (err: NetError) => Object.assign(o, { err, done: true }),
  )
  return o
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('dialServer (happy eyeballs)', () => {
  it('uses QUIC when it is ready before the race delay, and never starts the relay', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    expect(quic).toHaveLength(1)
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS * 2)
    expect(o.t?.path).toBe('quic')
    expect(relay).toHaveLength(0)
  })

  it('starts the relay at once when QUIC fails, and the QUIC error is not the result', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    quic[0]!.fail()
    await vi.advanceTimersByTimeAsync(0)
    expect(relay).toHaveLength(1)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('relay')
    expect(o.err).toBeUndefined()
  })

  it('starts the relay after the delay while QUIC hangs, then closes QUIC when it loses', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS - 1)
    expect(relay).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(relay).toHaveLength(1)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('relay')
    // The QUIC attempt is abandoned, and closed if it still completes.
    expect(quic[0]!.signal.aborted).toBe(true)
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(quic[0]!.t.closes).toBe(1)
  })

  it('prefers QUIC when both are ready together, and closes the relay', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
    relay[0]!.ok()
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('quic')
    expect(relay[0]!.t.closes).toBe(1)
  })

  it('takes QUIC if it wins while the relay is still connecting, and aborts the relay', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('quic')
    expect(relay[0]!.signal.aborted).toBe(true)
  })

  it('waits for QUIC when the relay fails first', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
    relay[0]!.fail()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.done).toBe(false)
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('quic')
  })

  it('reports one retriable error naming both paths when both fail', async () => {
    for (const order of ['quic-first', 'relay-first'] as const) {
      const { quic, relay, opts } = paths()
      const o = outcome(dialServer(INFO, opts))
      await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
      if (order === 'quic-first') {
        quic[0]!.fail()
        await vi.advanceTimersByTimeAsync(1)
        relay[0]!.fail()
      } else {
        relay[0]!.fail()
        await vi.advanceTimersByTimeAsync(1)
        quic[0]!.fail()
      }
      await vi.advanceTimersByTimeAsync(1)
      expect(o.err?.error).toEqual({ code: 'unreachable', message: BOTH_FAILED, retriable: true, field: 'address' })
      expect(o.err?.error.message).not.toBe(QUIC_ERROR)
    }
  })

  it('goes straight to the relay without WebTransport', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, { ...opts, hasWebTransport: false }))
    expect(quic).toHaveLength(0)
    expect(relay).toHaveLength(1)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(0)
    expect(o.t?.path).toBe('relay')
  })

  it('dials QUIC alone against a server without a relay (and keeps its error)', async () => {
    const { quic, relay, opts } = paths()
    const { relayUrl: _, ...old } = INFO
    const o = outcome(dialServer(old, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS * 2)
    expect(relay).toHaveLength(0)
    quic[0]!.fail()
    await vi.advanceTimersByTimeAsync(0)
    expect(o.err?.error.message).toBe(QUIC_ERROR)
  })

  it('honours only: relay / only: quic', async () => {
    const a = paths()
    void dialServer(INFO, { ...a.opts, only: 'relay' })
    expect([a.quic.length, a.relay.length]).toEqual([0, 1])
    const b = paths()
    void dialServer(INFO, { ...b.opts, only: 'quic' })
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS * 2)
    expect([b.quic.length, b.relay.length]).toEqual([1, 0])
  })

  it('aborting the dial aborts both attempts and rejects as an abort, not BOTH_FAILED', async () => {
    const { quic, relay, opts } = paths()
    const ctl = new AbortController()
    const o = outcome(dialServer(INFO, { ...opts, signal: ctl.signal }))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
    ctl.abort()
    expect(quic[0]!.signal.aborted).toBe(true)
    expect(relay[0]!.signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(o.done).toBe(true)
    expect(o.err).not.toBeInstanceOf(NetError)
    expect((o.err as unknown as Error).name).toBe('AbortError')
    // A path that still completes is closed, not leaked.
    relay[0]!.ok()
    quic[0]!.fail()
    await vi.advanceTimersByTimeAsync(1)
    expect(relay[0]!.t.closes).toBe(1)
  })

  it('aborting before the race delay never starts the relay', async () => {
    const { quic, relay, opts } = paths()
    const ctl = new AbortController()
    const o = outcome(dialServer(INFO, { ...opts, signal: ctl.signal }))
    ctl.abort()
    quic[0]!.fail()
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS * 2)
    expect(relay).toHaveLength(0)
    expect((o.err as unknown as Error).name).toBe('AbortError')
  })

  it.each<[string, Partial<DialOptions>]>([
    ['the race', {}],
    ['QUIC only', { only: 'quic' }],
    ['the relay only', { only: 'relay' }],
    ['no WebTransport', { hasWebTransport: false }],
  ])('an already aborted signal dials nothing (%s)', async (_, extra) => {
    const { quic, relay, opts } = paths()
    const ctl = new AbortController()
    ctl.abort()
    const o = outcome(dialServer(INFO, { ...opts, ...extra, signal: ctl.signal }))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS * 2)
    expect([quic.length, relay.length]).toEqual([0, 0])
    expect((o.err as unknown as Error).name).toBe('AbortError')
  })

  it('every dial tries QUIC first again', async () => {
    const { quic, relay, opts } = paths()
    const first = outcome(dialServer(INFO, opts))
    quic[0]!.fail()
    await vi.advanceTimersByTimeAsync(0)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(first.t?.path).toBe('relay')

    const second = outcome(dialServer(INFO, opts))
    expect(quic).toHaveLength(2)
    expect(relay).toHaveLength(1)
    quic[1]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(second.t?.path).toBe('quic')
  })
})

describe('dialServer says why a relay session is not on QUIC', () => {
  it('QUIC failed: the relay names the URL QUIC tried and the browser\'s error, never the QUIC-only message', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    const err = new NetError({ code: 'unreachable', message: QUIC_ERROR, retriable: true }, Object.assign(new Error('Opening handshake failed.'), { name: 'WebTransportError' }))
    quic[0]!.reject(err)
    await vi.advanceTimersByTimeAsync(0)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.path).toBe('relay')
    expect(o.t?.fallbackReason).toBe(`QUIC to ${INFO.url} failed: WebTransportError: Opening handshake failed.`)
    expect(o.t?.fallbackReason).not.toContain(QUIC_ERROR)
  })

  it('QUIC failed without a cause: the relay names the URL and the message', async () => {
    const { quic, relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    quic[0]!.fail(`Cannot open ${INFO.url}: TypeError: bad`)
    await vi.advanceTimersByTimeAsync(0)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.fallbackReason).toBe(`QUIC to ${INFO.url} failed: Cannot open ${INFO.url}: TypeError: bad`)
  })

  it('QUIC hung: the relay says QUIC was not ready in time', async () => {
    const { relay, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    await vi.advanceTimersByTimeAsync(RELAY_DELAY_MS)
    relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(1)
    expect(o.t?.fallbackReason).toBe(`QUIC (${INFO.url}) was not ready after ${RELAY_DELAY_MS / 1000} s.`)
  })

  it('no WebTransport, or the relay forced', async () => {
    const a = paths()
    const oa = outcome(dialServer(INFO, { ...a.opts, hasWebTransport: false }))
    a.relay[0]!.ok()
    const b = paths()
    const ob = outcome(dialServer(INFO, { ...b.opts, only: 'relay' }))
    b.relay[0]!.ok()
    await vi.advanceTimersByTimeAsync(0)
    expect(oa.t?.fallbackReason).toBe('This browser has no WebTransport.')
    expect(ob.t?.fallbackReason).toBe('The relay was forced (?transport=relay).')
  })

  it('a QUIC session carries no reason', async () => {
    const { quic, opts } = paths()
    const o = outcome(dialServer(INFO, opts))
    quic[0]!.ok()
    await vi.advanceTimersByTimeAsync(0)
    expect(o.t?.path).toBe('quic')
    expect(o.t?.fallbackReason).toBeUndefined()
  })
})
