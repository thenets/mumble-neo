import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectNativeChrome, NATIVE_CHROME_EVENT, nativeChrome, onNativeChrome, parseAction, resetNativeChrome } from './nativeChrome'

/** A neoNativeChrome with the contract's shape; `over` replaces parts of it. */
function fake(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    platform: 'darwin',
    setToolbar: vi.fn(),
    onAction: vi.fn(() => vi.fn()),
    ...over,
  }
}

afterEach(() => {
  resetNativeChrome()
  delete (globalThis as { neoNativeChrome?: unknown }).neoNativeChrome
})

describe('detectNativeChrome', () => {
  it('is null without one, and for anything without the contract’s shape', () => {
    expect(detectNativeChrome({})).toBeNull()
    expect(detectNativeChrome(null)).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: 'yes' })).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: fake({ version: '1' }) })).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: fake({ version: 0 }) })).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: fake({ platform: 'linux' }) })).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: fake({ setToolbar: undefined }) })).toBeNull()
    expect(detectNativeChrome({ neoNativeChrome: fake({ onAction: {} }) })).toBeNull()
    expect(
      detectNativeChrome(
        Object.defineProperty({}, 'neoNativeChrome', {
          get() {
            throw new Error('blocked')
          },
        }),
      ),
    ).toBeNull()
  })

  it('passes the model through as plain data', () => {
    const raw = fake()
    const c = detectNativeChrome({ neoNativeChrome: raw })!
    expect(c.version).toBe(1)
    expect(c.platform).toBe('darwin')
    const model = { rev: 3, title: 'Lobby', appearance: 'dark' as const, items: [] }
    c.setToolbar(model)
    expect(raw.setToolbar).toHaveBeenCalledWith(model)
    expect(raw.setToolbar.mock.calls[0]![0]).not.toBe(model)
  })

  it('passes only well-formed actions to the page', () => {
    let send: (a: unknown) => void = () => undefined
    const off = vi.fn()
    const raw = fake({
      onAction: vi.fn((cb: (a: unknown) => void) => {
        send = cb
        return off
      }),
    })
    const seen: unknown[] = []
    const unsubscribe = detectNativeChrome({ neoNativeChrome: raw })!.onAction((a) => seen.push(a))
    send({ type: 'select', rev: 2, item: 'server', entry: 'e3' })
    send({ type: 'select', rev: 2, item: 'settings' })
    send({ type: 'open', rev: 2, item: 'whisper', entry: 'ignored' })
    send({ type: 'select', item: 'settings' })
    send({ type: 'select', rev: 1, item: '' })
    send({ type: 'select', rev: 1, item: 'server', entry: 4 })
    send({ type: 'drop', rev: 1, item: 'server' })
    send('select')
    expect(seen).toEqual([
      { type: 'select', rev: 2, item: 'server', entry: 'e3' },
      { type: 'select', rev: 2, item: 'settings' },
      { type: 'open', rev: 2, item: 'whisper' },
    ])
    unsubscribe()
    expect(off).toHaveBeenCalled()
  })

  it('never lets a throwing native side reach the page', () => {
    const c = detectNativeChrome({
      neoNativeChrome: fake({
        setToolbar: () => {
          throw new Error('gone')
        },
        onAction: () => {
          throw new Error('gone')
        },
      }),
    })!
    expect(() => c.setToolbar({ rev: 1, title: '', appearance: 'dark', items: [] })).not.toThrow()
    const off = c.onAction(() => undefined)
    expect(() => off()).not.toThrow()

    const throwingOff = detectNativeChrome({
      neoNativeChrome: fake({
        onAction: () => () => {
          throw new Error('gone')
        },
      }),
    })!.onAction(() => undefined)
    expect(() => throwingOff()).not.toThrow()
  })
})

describe('parseAction', () => {
  it('drops an entry on open and keeps it on select', () => {
    expect(parseAction({ type: 'open', rev: 1, item: 'server' })).toEqual({ type: 'open', rev: 1, item: 'server' })
    expect(parseAction({ type: 'select', rev: NaN, item: 'server' })).toBeNull()
  })
})

describe('nativeChrome', () => {
  it('finds the capability when it arrives after the page started', () => {
    const target = new EventTarget()
    expect(nativeChrome()).toBeNull()
    const cb = vi.fn()
    const off = onNativeChrome(cb, target as unknown as Window)
    ;(globalThis as { neoNativeChrome?: unknown }).neoNativeChrome = fake()
    target.dispatchEvent(new Event(NATIVE_CHROME_EVENT))
    expect(cb).toHaveBeenCalledTimes(1)
    expect(nativeChrome()?.platform).toBe('darwin')
    // Cached once found.
    expect(nativeChrome()).toBe(nativeChrome())
    off()
    target.dispatchEvent(new Event(NATIVE_CHROME_EVENT))
    expect(cb).toHaveBeenCalledTimes(1)
  })
})
