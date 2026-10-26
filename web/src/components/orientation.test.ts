import { describe, expect, it, vi } from 'vitest'
import { fullscreenOrientation, lockOrientation, unlockOrientation } from './orientation'

describe('full screen turns the phone to the orientation that shows the video bigger', () => {
  it('a wide video on a phone in portrait goes landscape', () => {
    expect(fullscreenOrientation(1280, 720, 'portrait')).toBe('landscape')
  })

  it('a tall video on a phone in landscape goes portrait', () => {
    expect(fullscreenOrientation(720, 1280, 'landscape')).toBe('portrait')
  })

  it('a video already matching the phone leaves it alone', () => {
    expect(fullscreenOrientation(1920, 1080, 'landscape')).toBeNull()
    expect(fullscreenOrientation(1080, 1920, 'portrait')).toBeNull()
  })

  it('a square video, or one whose size is not known yet, leaves it alone', () => {
    expect(fullscreenOrientation(800, 800, 'portrait')).toBeNull()
    expect(fullscreenOrientation(0, 0, 'portrait')).toBeNull()
    expect(fullscreenOrientation(1280, 0, 'portrait')).toBeNull()
    expect(fullscreenOrientation(NaN, 720, 'portrait')).toBeNull()
  })
})

describe('locking and unlocking never throw or reject', () => {
  it('locks through screen.orientation.lock', async () => {
    const lock = vi.fn(() => Promise.resolve())
    await lockOrientation('landscape', { lock, unlock: () => undefined })
    expect(lock).toHaveBeenCalledWith('landscape')
  })

  it('is silent where lock rejects (desktop browsers) or throws', async () => {
    await expect(lockOrientation('landscape', { lock: () => Promise.reject(new Error('NotSupportedError')), unlock: () => undefined })).resolves.toBe(false)
    await expect(
      lockOrientation('portrait', {
        lock: () => {
          throw new Error('sync')
        },
        unlock: () => undefined,
      }),
    ).resolves.toBe(false)
  })

  it('is silent where there is no lock at all (iOS Safari) or no screen.orientation', async () => {
    await expect(lockOrientation('landscape', {})).resolves.toBe(false)
    await expect(lockOrientation('landscape', undefined)).resolves.toBe(false)
    expect(() => unlockOrientation({})).not.toThrow()
    expect(() => unlockOrientation(undefined)).not.toThrow()
  })

  it('unlocks through screen.orientation.unlock, swallowing a throw', () => {
    const unlock = vi.fn()
    unlockOrientation({ unlock })
    expect(unlock).toHaveBeenCalledOnce()
    expect(() =>
      unlockOrientation({
        unlock: () => {
          throw new Error('InvalidStateError')
        },
      }),
    ).not.toThrow()
  })
})
