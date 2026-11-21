import { describe, expect, it, vi } from 'vitest'
import { FAKE_CONFIG, fakeCamera, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { Perm, PERM_ALL } from '../contracts/domain'
import { initialState, reduce } from './reducer'
import { cameraBlocker, cameraOffInBackground, channelCameras, gridCameras, localCameraStore, ownCamera, sameWanted, wantedCameras, UNMEASURED_SHORT_SIDE, type WantedInputs } from './camera'

const synced = reduce(initialState, {
  type: 'event',
  event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 },
})
const state = reduce(synced, { type: 'status', status: { phase: 'connected', session: 1 } })
const ok = { encode: true, decode: true }
const delta = (s: typeof state, session: number, camera: ReturnType<typeof fakeCamera> | null, v: number) =>
  reduce(s, { type: 'event', event: { kind: 'userState', user: { session, camera }, actor: session, version: v } })
const base: WantedInputs = { autoShow: true, shown: new Set(), tiles: new Map(), viewQuality: 'auto', pageHidden: false, decode: true }

describe('UserState.camera in the roster', () => {
  it('a delta sets and clears a camera; other fields stay', () => {
    expect(state.users.get(3)!.camera).toBeNull() // Bob
    const on = delta(state, 3, fakeCamera(500), 2)
    expect(on.users.get(3)!.camera?.shareId).toBe(500)
    expect(on.users.get(3)!.selfMute).toBe(true)
    const off = delta(on, 3, null, 3)
    expect(off.users.get(3)!.camera).toBeNull()
    // A delta without the field leaves it alone.
    const other = reduce(on, { type: 'event', event: { kind: 'userState', user: { session: 3, selfMute: false }, actor: 3, version: 3 } })
    expect(other.users.get(3)!.camera?.shareId).toBe(500)
  })
})

describe('own camera and its gates', () => {
  const live = { phase: 'live', shareId: 9, width: 1280, height: 720, framerate: 30, quality: 'auto', device: '' } as const
  it('is live only when the engine and the server agree', () => {
    expect(ownCamera({ phase: 'idle' }, null)).toEqual({ phase: 'idle' })
    expect(ownCamera(live, { camera: null })).toEqual({ phase: 'starting' })
    expect(ownCamera(live, { camera: fakeCamera(9) })).toEqual({ phase: 'live', width: 1280, height: 720, framerate: 30 })
  })

  it('needs a connection, the server switch, an encoder and the Camera permission', () => {
    expect(cameraBlocker(state, ok)).toBeNull()
    expect(cameraBlocker(state, null)).toMatch(/Checking/)
    expect(cameraBlocker(state, { encode: false, decode: true, reason: 'No VP9 encoder.' })).toBe('No VP9 encoder.')
    expect(cameraBlocker({ ...state, config: { ...FAKE_CONFIG, camera: { ...FAKE_CONFIG.camera, enabled: false } } }, ok)).toMatch(/turned off/)
    const denied = reduce(state, { type: 'permission', channel: 1, permissions: PERM_ALL & ~Perm.Camera })
    expect(cameraBlocker(denied, ok)).toMatch(/permission/)
    expect(cameraBlocker(reduce(state, { type: 'status', status: { phase: 'idle' } }), ok)).toBe('Not connected')
  })
})

describe('which cameras to receive', () => {
  const withBob = delta(state, 3, fakeCamera(500), 2)

  it('the cameras of your channel only, never yours, by name', () => {
    const mine = delta(withBob, 1, fakeCamera(501), 3)
    expect(channelCameras(mine).map((u) => u.name)).toEqual(['Alice', 'Bob']) // Carol is in Gaming
  })

  it('automatic: every camera; off: only the ones you chose', () => {
    expect(gridCameras(withBob, true, new Set()).map((u) => u.session)).toEqual([2, 3])
    expect(gridCameras(withBob, false, new Set([3])).map((u) => u.session)).toEqual([3])
    expect(wantedCameras(withBob, { ...base, autoShow: false, shown: new Set() })).toEqual([])
  })

  it('a tile out of view is not received; an unmeasured one asks for 360p; a measured one for its size', () => {
    const tiles = new Map([
      [2, { visible: false, width: 320, height: 180, dpr: 1 }],
    ])
    expect(wantedCameras(withBob, { ...base, tiles })).toEqual([{ session: 3, cap: { maxShortSide: UNMEASURED_SHORT_SIDE, maxFps: 0, maxBitrate: 0 } }])
    tiles.set(2, { visible: true, width: 320, height: 180, dpr: 2 })
    expect(wantedCameras(withBob, { ...base, tiles })[0]).toEqual({ session: 2, cap: { maxShortSide: 360, maxFps: 0, maxBitrate: 0 } })
  })

  it('the viewer preset caps every camera', () => {
    expect(wantedCameras(withBob, { ...base, viewQuality: 'low' })).toEqual([
      { session: 2, cap: { maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 } },
      { session: 3, cap: { maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 } },
    ])
    expect(wantedCameras(withBob, { ...base, viewQuality: 'high' })[0]!.cap).toEqual({ maxShortSide: 0, maxFps: 0, maxBitrate: 0 })
  })

  it('nothing while the page has been hidden, without a decoder, or offline', () => {
    expect(wantedCameras(withBob, { ...base, pageHidden: true })).toEqual([])
    expect(wantedCameras(withBob, { ...base, decode: false })).toEqual([])
    expect(wantedCameras(reduce(withBob, { type: 'status', status: { phase: 'idle' } }), base)).toEqual([])
  })

  it('a resize within a step is the same wanted set (no request)', () => {
    const at = (w: number) => wantedCameras(withBob, { ...base, tiles: new Map([[2, { visible: true, width: w, height: (w * 9) / 16, dpr: 1 }]]) })
    expect(sameWanted(at(300), at(330))).toBe(true)
    expect(sameWanted(at(300), at(1000))).toBe(false)
  })
})

describe('the Android app going to the background', () => {
  it('turns a live or starting camera off, leaves an idle one alone, and detaches', () => {
    let fire: () => void = () => undefined
    const off = vi.fn()
    const desktop = {
      onBackground: (f: () => void) => {
        fire = f
        return off
      },
    }
    const engine = { stopCamera: vi.fn() }
    const detach = cameraOffInBackground(engine, desktop)
    localCameraStore.set({ phase: 'idle' })
    fire()
    expect(engine.stopCamera).not.toHaveBeenCalled()
    localCameraStore.set({ phase: 'starting' })
    fire()
    localCameraStore.set({ phase: 'live', shareId: 1, width: 720, height: 1280, framerate: 30, quality: 'auto', device: '' })
    fire()
    expect(engine.stopCamera).toHaveBeenCalledTimes(2)
    // Off without an error: no "Your camera turned off: …" error toast.
    expect(engine.stopCamera).toHaveBeenCalledWith()
    detach()
    expect(off).toHaveBeenCalled()
    localCameraStore.set({ phase: 'idle' })
  })

  it('does nothing without the hook (a browser, the desktop app, an older Android app)', () => {
    const engine = { stopCamera: vi.fn() }
    expect(() => cameraOffInBackground(engine, null)()).not.toThrow()
    expect(() => cameraOffInBackground(engine, {})()).not.toThrow()
    expect(engine.stopCamera).not.toHaveBeenCalled()
  })
})
