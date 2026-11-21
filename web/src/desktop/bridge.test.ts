import { describe, expect, it, vi } from 'vitest'
import { detectDesktop, hasGlobalPushToTalk } from './bridge'

/** A neoDesktop with the contract's shape; `over` replaces parts of it. */
function fake(over: Record<string, unknown> = {}) {
  return {
    version: '1.0.0',
    platform: 'linux',
    onPushToTalk: vi.fn(() => vi.fn()),
    setPushToTalkKey: vi.fn(async () => ({ ok: true, mode: 'hold' })),
    setBadge: vi.fn(),
    setStatus: vi.fn(),
    switchServer: vi.fn(),
    ...over,
  }
}

describe('detectDesktop', () => {
  it('is null in a browser and for anything without the contract’s shape', () => {
    expect(detectDesktop({})).toBeNull()
    expect(detectDesktop(null)).toBeNull()
    expect(detectDesktop({ neoDesktop: 'yes' })).toBeNull()
    expect(detectDesktop({ neoDesktop: fake({ version: 1 }) })).toBeNull()
    expect(detectDesktop({ neoDesktop: fake({ platform: 'haiku' }) })).toBeNull()
    expect(detectDesktop({ neoDesktop: fake({ setBadge: undefined }) })).toBeNull()
    expect(detectDesktop({ neoDesktop: fake({ switchServer: 'go' }) })).toBeNull()
    // A getter that throws is no bridge either.
    expect(
      detectDesktop(
        Object.defineProperty({}, 'neoDesktop', {
          get() {
            throw new Error('blocked')
          },
        }),
      ),
    ).toBeNull()
  })

  it('wraps a valid bridge: same version and platform, calls passed through', async () => {
    const raw = fake({ platform: 'darwin' })
    const d = detectDesktop({ neoDesktop: raw })!
    expect(d.version).toBe('1.0.0')
    expect(d.platform).toBe('darwin')
    d.setBadge(3.7)
    expect(raw.setBadge).toHaveBeenCalledWith(3)
    d.setBadge(-2)
    expect(raw.setBadge).toHaveBeenLastCalledWith(0)
    d.setStatus({ connected: true, muted: false, deafened: false, talking: true, extra: 1 } as never)
    expect(raw.setStatus).toHaveBeenCalledWith({ connected: true, muted: false, deafened: false, talking: true })
    d.switchServer()
    expect(raw.switchServer).toHaveBeenCalledTimes(1)
    expect(await d.setPushToTalkKey('F13')).toEqual({ ok: true, mode: 'hold' })
    expect(raw.setPushToTalkKey).toHaveBeenCalledWith('F13')
  })

  it('accepts the Android app’s bridge, which has no global push-to-talk key', async () => {
    const raw = fake({
      platform: 'android',
      setPushToTalkKey: vi.fn(async (acc: string | null) =>
        acc === null ? { ok: true } : { ok: false, error: 'Global push-to-talk keys are not available on Android' },
      ),
    })
    const d = detectDesktop({ neoDesktop: raw })!
    expect(d.platform).toBe('android')
    expect(hasGlobalPushToTalk(d)).toBe(false)
    expect(await d.setPushToTalkKey(null)).toEqual({ ok: true })
    expect(await d.setPushToTalkKey('F13')).toEqual({ ok: false, error: 'Global push-to-talk keys are not available on Android' })
    for (const platform of ['linux', 'darwin', 'win32'] as const) expect(hasGlobalPushToTalk(detectDesktop({ neoDesktop: fake({ platform }) })!)).toBe(true)
    // Still strict: near misses are no bridge.
    for (const platform of ['Android', 'ios', '', undefined]) expect(detectDesktop({ neoDesktop: fake({ platform }) })).toBeNull()
  })

  it('onPushToTalk passes booleans and returns a safe unsubscribe', () => {
    const off = vi.fn(() => {
      throw new Error('twice')
    })
    let cb: (v: unknown) => void = () => undefined
    const raw = fake({
      onPushToTalk: vi.fn((f: (v: unknown) => void) => {
        cb = f
        return off
      }),
    })
    const got: boolean[] = []
    const unsubscribe = detectDesktop({ neoDesktop: raw })!.onPushToTalk((down) => got.push(down))
    cb(true)
    cb('yes')
    cb(false)
    expect(got).toEqual([true, false, false])
    expect(() => unsubscribe()).not.toThrow()
    expect(off).toHaveBeenCalled()
  })

  it('onBackground is optional: without it nothing fires, with it the callback and unsubscribe pass through', () => {
    // The desktop app (and an older Android app) has none; the bridge is still detected.
    const without = detectDesktop({ neoDesktop: fake() })!
    expect(without).not.toBeNull()
    const cb0 = vi.fn()
    expect(() => without.onBackground!(cb0)()).not.toThrow()
    expect(cb0).not.toHaveBeenCalled()

    let fire: (v?: unknown) => void = () => undefined
    const off = vi.fn()
    const d = detectDesktop({
      neoDesktop: fake({
        platform: 'android',
        onBackground: vi.fn((f: (v?: unknown) => void) => {
          fire = f
          return off
        }),
      }),
    })!
    const cb = vi.fn()
    const unsubscribe = d.onBackground!(cb)
    fire('ignored')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith()
    unsubscribe()
    expect(off).toHaveBeenCalled()

    const boom = detectDesktop({
      neoDesktop: fake({
        onBackground: () => {
          throw new Error('gone')
        },
      }),
    })!
    expect(() => boom.onBackground!(cb)()).not.toThrow()
  })

  it('a throwing or odd preload costs the feature, not the page', async () => {
    const boom = () => {
      throw new Error('preload gone')
    }
    const d = detectDesktop({ neoDesktop: fake({ setBadge: boom, setStatus: boom, switchServer: boom, onPushToTalk: boom, setPushToTalkKey: boom }) })!
    expect(() => d.setBadge(1)).not.toThrow()
    expect(() => d.setStatus({ connected: false, muted: false, deafened: false, talking: false })).not.toThrow()
    expect(() => d.switchServer()).not.toThrow()
    expect(() => d.onPushToTalk(() => undefined)()).not.toThrow()
    expect(await d.setPushToTalkKey('F13')).toEqual({ ok: false, error: 'preload gone' })

    const odd = async (answer: unknown) => detectDesktop({ neoDesktop: fake({ setPushToTalkKey: async () => answer }) })!.setPushToTalkKey('F13')
    expect((await odd(undefined)).ok).toBe(false)
    expect(await odd({ ok: true, mode: 'sideways' })).toEqual({ ok: true })
    expect(await odd({ ok: true, mode: 'toggle' })).toEqual({ ok: true, mode: 'toggle' })
    expect(await odd({ ok: false })).toEqual({ ok: false, error: 'The desktop app could not use this key.' })
    expect(await odd({ ok: false, error: 'taken by another app' })).toEqual({ ok: false, error: 'taken by another app' })
  })
})
