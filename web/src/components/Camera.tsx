// Camera video in the conversation (docs/protocol.md section 12):
//
//   CameraControls  the voice bar's Camera split button: a latched toggle
//                   (on / off, aria-disabled with the reason in its tooltip
//                   when it cannot start) and a caret menu with the cameras
//                   to pick from, "Camera quality" (the most you send), and
//                   Camera settings…; in the phone dock, one Camera segment.
//                   Hidden while the server has cameras off and yours is off.
//   CameraGrid      the cameras of your channel above the chat (desktop and
//                   phone): your own preview first (mirrored, from the local
//                   stream: never round-tripped), then everyone else's, as a
//                   grid of 16:9 tiles. A click (or Enter) on a tile enlarges
//                   it across the grid with the others in a row under it;
//                   again, or Esc, goes back. Each remote tile reports whether
//                   it is in view and how big it is (state/camera.ts turns
//                   that into the subscriptions and caps); its canvas is
//                   handed to the engine, which draws decoded frames into it
//                   from its worker (VideoDecoder + OffscreenCanvas: never a
//                   <video> for remote data).
//   CameraBadge     the camera mark beside a name in the member list and the
//                   channel tree: a button where it can act (show the camera
//                   when cameras do not show by themselves; enlarge it when
//                   they do), else a plain mark that says why.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { SessionId, User } from '../contracts/domain'
import type { CameraQuality } from '../contracts/engine'
import { listDevices, onDeviceChange, deviceChoices, type DeviceChoice } from '../audio/devices'
import { selfUser, useApp } from '../state/app'
import {
  cameraBlocker,
  cameraShownStore,
  cameraViewStore,
  focusCamera,
  gridCameras,
  ownCamera,
  reportTile,
  setCameraDevice,
  setCameraQuality,
  setCameraShown,
  toggleCamera,
  useCameraFocus,
  useCameraPreview,
  useCameraStats,
  useCameraSupport,
  useLocalCamera,
} from '../state/camera'
import { useEngine } from '../state/engine'
import { shallowArray, useStore } from '../state/store'
import { useTalking } from '../state/talking'
import { useUi } from '../state/ui'
import { useSetting } from '../settings/useSettings'
import { Caret, DockItem, Menu, type MenuEntry } from '../vista'
import { CAMERA_QUALITY_INFO, CAMERA_QUALITY_ORDER } from './cameraLabels'
import { Glyph } from './convIcons'
import { openSettings } from './SettingsPage'
import { formatBitrate } from './ScreenViewer'

export interface CameraCommand {
  /** False while the server has cameras off (and yours is off). */
  visible: boolean
  /** On, or turning on. */
  pressed: boolean
  starting: boolean
  /** Why it cannot turn on now, or null. */
  blocked: string | null
  title: string
  onClick: () => void
}

/** The Camera button's state and action. */
export function useCameraCommand(): CameraCommand {
  const engine = useEngine()
  const self = useApp(selfUser)
  const local = useLocalCamera()
  const support = useCameraSupport()
  const enabled = useApp((s) => s.config?.camera.enabled ?? false)
  const blocked = useApp((s) => cameraBlocker(s, support))
  const own = ownCamera(local, self)
  const title =
    own.phase === 'live'
      ? `Turn your camera off (${own.height}p, ${own.framerate} fps)`
      : own.phase === 'starting'
        ? 'Turning your camera on… (click to cancel)'
        : (blocked ?? 'Turn your camera on')
  return {
    visible: enabled || own.phase !== 'idle',
    pressed: own.phase !== 'idle',
    starting: own.phase === 'starting',
    blocked: own.phase === 'idle' ? blocked : null,
    title,
    onClick: () => {
      if (own.phase === 'idle' && blocked) return
      // Inside the click: getUserMedia may prompt.
      toggleCamera(engine)
    },
  }
}

/** The video inputs, read on mount, when the menu opens and on every plug/unplug. */
function useCameraChoices(): [DeviceChoice[], () => void] {
  const [choices, setChoices] = useState<DeviceChoice[]>(() => deviceChoices([], 'videoinput'))
  const refresh = useCallback(() => {
    listDevices()
      .then((d) => setChoices(deviceChoices(d.cameras, 'videoinput')))
      .catch(() => setChoices(deviceChoices([], 'videoinput')))
  }, [])
  useEffect(() => {
    refresh()
    return onDeviceChange(refresh)
  }, [refresh])
  return [choices, refresh]
}

/** The camera menu: the devices, then Camera quality, then Camera settings…. */
export function cameraMenuEntries(m: { choices: readonly DeviceChoice[]; device: string; quality: CameraQuality; onDevice: (v: string) => void; onQuality: (q: CameraQuality) => void; onSettings: () => void }): MenuEntry[] {
  const device = m.choices.some((c) => c.value === m.device) ? m.device : ''
  return [
    ...m.choices.map((c): MenuEntry => ({ kind: 'radio', mark: 'check', label: c.label, checked: c.value === device, onSelect: () => m.onDevice(c.value) })),
    { kind: 'separator' },
    { kind: 'note', label: 'Camera quality' },
    ...CAMERA_QUALITY_ORDER.map(
      (q): MenuEntry => ({ kind: 'radio', label: CAMERA_QUALITY_INFO[q].label, hint: CAMERA_QUALITY_INFO[q].send, checked: q === m.quality, onSelect: () => m.onQuality(q) }),
    ),
    { kind: 'separator' },
    { label: 'Camera settings…', onSelect: m.onSettings },
  ]
}

function CameraMenu() {
  const device = useSetting('cameraDeviceId')
  const quality = useSetting('cameraQuality')
  const [choices, refresh] = useCameraChoices()
  const items = cameraMenuEntries({ choices, device, quality, onDevice: setCameraDevice, onQuality: setCameraQuality, onSettings: () => openSettings('video') })
  return (
    <Menu
      label="Camera"
      placement="up"
      align="end"
      className="conv-devmenu cam-menu v-menu--scroll"
      anchorClassName="conv-split__anchor"
      items={items}
      trigger={(p) => (
        <button
          className="v-btn conv-split__caret"
          type="button"
          aria-label="Camera options"
          title="Choose camera and quality"
          data-camera-menu
          {...p}
          onClick={(e) => {
            if (!p['aria-expanded']) refresh()
            p.onClick(e)
          }}
          onKeyDown={(e) => {
            if (!p['aria-expanded']) refresh()
            p.onKeyDown(e)
          }}
        >
          <Caret />
        </button>
      )}
    />
  )
}

/** The voice bar's Camera split button; dock: the phone's single segment. */
export function CameraControls({ dock = false }: { dock?: boolean }) {
  const cmd = useCameraCommand()
  if (!cmd.visible) return null
  const props = {
    'data-camera-toggle': true,
    onClick: cmd.onClick,
    'aria-pressed': cmd.pressed,
    'aria-disabled': cmd.blocked !== null ? true : undefined,
    'aria-busy': cmd.starting || undefined,
    'aria-label': 'Camera',
    title: cmd.title,
  } as const
  if (dock) return <DockItem icon={<Glyph name={cmd.pressed ? 'video' : 'video-off'} size={20} />} label={cmd.pressed ? 'Cam off' : 'Camera'} {...props} />
  return (
    <span className="conv-split conv-camera">
      <button className="v-btn v-btn--icon conv-sq conv-sq--toggle conv-split__main" type="button" {...props}>
        <Glyph name={cmd.pressed ? 'video' : 'video-off'} />
      </button>
      <CameraMenu />
    </span>
  )
}

// ─── the grid ────────────────────────────────────────────────────────────────

/** Canvases already handed to the engine (StrictMode runs the attach effect twice). */
const transferred = new WeakSet<HTMLCanvasElement>()

export function CameraGrid() {
  const local = useLocalCamera()
  const self = useApp(selfUser)
  const autoShow = useSetting('cameraAutoShow')
  const shown = useStore(cameraShownStore, (s) => s)
  const users = useApp((s) => gridCameras(s, autoShow, shown), shallowArray)
  const focus = useCameraFocus()
  const epoch = useStore(cameraViewStore, (v) => v.epoch)
  const decode = useCameraSupport()?.decode ?? true
  const own = ownCamera(local, self)
  const root = useRef<HTMLElement>(null)
  if (!self) return null
  const showSelf = own.phase !== 'idle'
  const remote = decode ? users : []
  const count = remote.length + (showSelf ? 1 : 0)
  if (count === 0) return null
  const focused = focus !== null && (focus === self.session ? showSelf : remote.some((u) => u.session === focus)) ? focus : null
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape' && focused !== null) {
      e.preventDefault()
      focusCamera(null)
    }
  }
  return (
    <section
      ref={root}
      className={`cam-grid${focused !== null ? ' is-focus' : ''} cam-grid--n${Math.min(count, 9)}`}
      aria-label="Cameras"
      data-camera-grid
      onKeyDown={onKey}
    >
      {showSelf ? <SelfTile session={self.session} focused={focused === self.session} live={own.phase === 'live'} /> : null}
      {remote.map((u) => (
        <RemoteTile key={`${u.session}:${epoch}`} user={u} focused={focused === u.session} rootRef={root} />
      ))}
    </section>
  )
}

function tileKeys(session: SessionId, focused: boolean) {
  const toggle = () => focusCamera(focused ? null : session)
  return {
    role: 'button',
    tabIndex: 0,
    'aria-pressed': focused,
    onClick: toggle,
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        toggle()
      }
    },
  } as const
}

/** Your own camera, from the local stream, mirrored (as a mirror shows you). */
function SelfTile({ session, focused, live }: { session: SessionId; focused: boolean; live: boolean }) {
  const stream = useCameraPreview()
  const speaking = useTalking(session) !== null
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const v = ref.current
    if (!v) return
    if (v.srcObject !== stream) v.srcObject = stream
    if (stream) void v.play().catch(() => undefined)
  }, [stream])
  return (
    <div
      className={`cam-tile is-self${focused ? ' is-focused' : ''}${speaking ? ' is-speaking' : ''}`}
      data-camera-tile="self"
      aria-label={focused ? 'Your camera (enlarged). Click to go back to the grid' : 'Your camera. Click to enlarge'}
      title="Your camera, as others see it (mirrored here)"
      {...tileKeys(session, focused)}
    >
      {/* Local capture only: the self preview never carries remote data. */}
      <video ref={ref} className="cam-tile__video" muted playsInline autoPlay aria-hidden="true" />
      <span className="cam-tile__name">
        <span className={`cam-tile__dot${live ? ' is-live' : ''}`} aria-hidden="true" />
        You{live ? '' : ' · starting…'}
      </span>
    </div>
  )
}

function RemoteTile({ user, focused, rootRef }: { user: User; focused: boolean; rootRef: RefObject<HTMLElement | null> }) {
  const engine = useEngine()
  const ref = useRef<HTMLCanvasElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const speaking = useTalking(user.session) !== null
  const stats = useCameraStats(user.session)
  const diagnostics = useUi((s) => s.diagnosticsOpen)
  const session = user.session

  useLayoutEffect(() => {
    const c = ref.current
    if (!c || transferred.has(c)) return
    transferred.add(c)
    engine.attachCameraCanvas(session, c)
  }, [engine, session])

  // Where the tile is: in view (intersection with the grid's scroll area and the page) and its size.
  useEffect(() => {
    const el = box.current
    if (!el) return
    let visible = true
    const send = () => {
      const r = el.getBoundingClientRect()
      reportTile(session, { visible, width: Math.round(r.width), height: Math.round(r.height), dpr: window.devicePixelRatio || 1 })
    }
    const io = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver((es) => {
      for (const e of es) visible = e.isIntersecting
      send()
    }, { root: null, threshold: 0 }) : null
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(send) : null
    io?.observe(el)
    ro?.observe(el)
    send()
    return () => {
      io?.disconnect()
      ro?.disconnect()
      reportTile(session, null)
    }
  }, [session, rootRef])

  const cam = user.camera
  return (
    <div
      ref={box}
      className={`cam-tile${focused ? ' is-focused' : ''}${speaking ? ' is-speaking' : ''}`}
      data-camera-tile={session}
      aria-label={focused ? `${user.name}’s camera (enlarged). Click to go back to the grid` : `${user.name}’s camera. Click to enlarge`}
      {...tileKeys(session, focused)}
    >
      <canvas ref={ref} className="cam-tile__canvas" role="img" aria-label={`${user.name}’s camera`} />
      <span className="cam-tile__name">{user.name}</span>
      {diagnostics && stats ? (
        <span className="cam-tile__stats" data-camera-stats>
          {stats.width}×{stats.height} · {Math.round(stats.fps)} fps · {formatBitrate(stats.bitrate)}
          {cam ? ` · sent ${cam.height}p${cam.framerate}` : ''}
        </span>
      ) : null}
    </div>
  )
}

// ─── the badge ───────────────────────────────────────────────────────────────

export function CameraBadge({ user, own }: { user: User; own: boolean }) {
  const autoShow = useSetting('cameraAutoShow')
  const sameChannel = useApp((s) => {
    const me = selfUser(s)
    return me !== null && me.channel === user.channel
  })
  const shown = useStore(cameraShownStore, (s) => s.has(user.session))
  const focused = useCameraFocus() === user.session
  const decode = useCameraSupport()?.decode ?? true
  if (!user.camera) return null
  const cam = user.camera
  const what = `Camera on (${cam.height}p, ${cam.framerate} fps)`
  const why = own ? 'Your camera is on' : !sameChannel ? `${what}. Join their channel to see it` : !decode ? `${what}. This browser cannot show camera video` : null
  if (why) {
    return (
      <span className={`cam-badge is-static${own ? ' is-own' : ''}`} role="img" aria-label={own ? 'Your camera is on' : `${user.name}’s camera is on`} title={why} data-camera-badge-static={user.session}>
        <Glyph name="video" size={12} />
      </span>
    )
  }
  const pressed = autoShow ? focused : shown
  const label = autoShow ? (focused ? `Back to the camera grid` : `Enlarge ${user.name}’s camera`) : shown ? `Hide ${user.name}’s camera` : `Show ${user.name}’s camera`
  return (
    <button
      className="cam-badge"
      type="button"
      data-camera-badge={user.session}
      aria-pressed={pressed}
      aria-label={label}
      title={`${what}: ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
      onClick={(e) => {
        e.stopPropagation()
        if (autoShow) focusCamera(focused ? null : user.session)
        else setCameraShown(user.session, !shown)
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <Glyph name="video" size={12} />
    </button>
  )
}
