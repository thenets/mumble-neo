// The screen share viewer: the share you watch (one at a time, ui.viewing)
// above the chat, in a split you can resize by dragging the bar under it or
// with the arrow keys, and full screen on request. Its audio has its own
// mute and volume (0-200 %, per sharer, apart from their voice volume), and
// in diagnostics mode the pipeline stats sit on the picture. On a phone, full
// screen turns it to the picture's orientation (orientation.ts).
//
// The engine draws into the canvas from its worker: attachShareCanvas takes
// the element over (transferControlToOffscreen), so a new watch gets a new
// <canvas> (keyed by the viewer epoch) and an element is handed over once.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { SessionId } from '../contracts/domain'
import type { ShareStats } from '../contracts/engine'
import { useUser } from '../state/app'
import { useEngine } from '../state/engine'
import { stopWatching, useShareStats } from '../state/share'
import { setUi, uiStore, useUi, VIEWER_SPLIT_RANGE } from '../state/ui'
import { shareVolumes, volumeKey } from '../settings/localVolumes'
import { LiveBadge } from '../vista'
import { Glyph } from './convIcons'
import { fullscreenOrientation, lockOrientation, unlockOrientation, viewportOrientation, type Orientation } from './orientation'

/** Canvases already handed to the engine (StrictMode runs the attach effect twice). */
const transferred = new WeakSet<HTMLCanvasElement>()

export function ScreenViewer() {
  const viewing = useUi((s) => s.viewing)
  if (viewing === null) return null
  return <Viewer session={viewing} />
}

export function clampSplit(f: number): number {
  return Math.min(VIEWER_SPLIT_RANGE[1], Math.max(VIEWER_SPLIT_RANGE[0], f))
}

function Viewer({ session }: { session: SessionId }) {
  const engine = useEngine()
  const user = useUser(session)
  const epoch = useUi((s) => s.viewerEpoch)
  const split = useUi((s) => s.viewerSplit)
  const diagnostics = useUi((s) => s.diagnosticsOpen)
  const key = volumeKey(user ?? { session })
  const v = shareVolumes.use(key)
  const stats = useShareStats(session)
  const root = useRef<HTMLElement>(null)
  const [full, setFull] = useState(false)

  useEffect(() => {
    const on = () => setFull(document.fullscreenElement !== null && document.fullscreenElement === root.current)
    document.addEventListener('fullscreenchange', on)
    return () => document.removeEventListener('fullscreenchange', on)
  }, [])

  // In full screen, turn the phone to the orientation that shows the picture
  // bigger, again whenever the picture changes shape (the sharer resized the
  // window); a size not known yet waits for the first one. Leaving full screen
  // (the button, Esc, the back gesture) or closing the viewer unlocks it.
  const lockedTo = useRef<Orientation | null>(null)
  const picW = user?.screenShare?.width || stats?.width || 0
  const picH = user?.screenShare?.height || stats?.height || 0
  useEffect(() => {
    if (!full) return
    return () => {
      lockedTo.current = null
      unlockOrientation()
    }
  }, [full])
  useEffect(() => {
    if (!full) return
    const want = fullscreenOrientation(picW, picH, lockedTo.current ?? viewportOrientation())
    if (!want) return
    lockedTo.current = want
    void lockOrientation(want)
  }, [full, picW, picH])

  const share = user?.screenShare
  if (!user || !share) return null
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void root.current?.requestFullscreen?.().catch(() => undefined)
  }
  const pct = Math.round(v.volume * 100)
  const hasAudioTrack = share.audioChannels > 0
  const name = `${user.name}’s screen`

  return (
    <>
      <section
        className={`viewer conv-viewer${full ? ' is-fullscreen' : ''}`}
        ref={root}
        aria-label={name}
        style={{ height: `${split * 100}%` }}
        data-viewer-session={session}
      >
        <div className="viewer-bar conv-viewer__bar">
          <LiveBadge decorative />
          <span className="conv-viewer__title" title={name}>
            {name}
          </span>
          <span className="conv-viewer__meta">
            {share.width}×{share.height}
          </span>
          <span className="conv-viewer__spacer" />
          {hasAudioTrack ? (
            <div className="conv-viewer__audio" role="group" aria-label="Screen audio">
              <button
                className="v-btn v-btn--icon conv-sq"
                type="button"
                data-viewer-mute
                aria-pressed={v.muted}
                aria-label="Mute screen audio"
                title={
                  v.muted ? 'Unmute screen audio' : share.hasAudio ? 'Mute screen audio (for you only)' : 'The sharer has paused their audio'
                }
                onClick={() => shareVolumes.set(key, { muted: !v.muted })}
              >
                <Glyph name={v.muted || !share.hasAudio ? 'speaker-off' : 'speaker'} />
              </button>
              <input
                className="v-range viewer-volume"
                type="range"
                min={0}
                max={200}
                step={5}
                value={pct}
                aria-label="Screen audio volume"
                aria-valuetext={`${pct}%`}
                onChange={(e) => shareVolumes.set(key, { volume: Number(e.currentTarget.value) / 100 })}
              />
              <span className="conv-viewer__pct">{pct}%</span>
            </div>
          ) : (
            <span className="conv-viewer__meta" title="This share was started without audio">
              no audio
            </span>
          )}
          <button
            className="v-btn v-btn--icon conv-sq"
            type="button"
            data-viewer-fullscreen
            aria-pressed={full}
            aria-label="Full screen"
            title={full ? 'Leave full screen (Esc)' : 'Full screen'}
            onClick={toggleFull}
          >
            <Glyph name={full ? 'shrink' : 'expand'} />
          </button>
          <button
            className="v-btn v-btn--icon conv-sq"
            type="button"
            data-viewer-close
            aria-label="Stop watching"
            title="Stop watching"
            onClick={() => stopWatching(engine)}
          >
            <Glyph name="close" />
          </button>
        </div>
        <div className="conv-viewer__stage" onDoubleClick={toggleFull}>
          <ShareCanvas key={`${session}:${epoch}`} session={session} label={name} />
          {diagnostics ? <StatsOverlay stats={stats} /> : null}
        </div>
      </section>
      {full ? null : <Splitter split={split} />}
    </>
  )
}

function ShareCanvas({ session, label }: { session: SessionId; label: string }) {
  const engine = useEngine()
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const c = ref.current
    if (!c || transferred.has(c)) return
    transferred.add(c)
    engine.attachShareCanvas(session, c)
  }, [engine, session])
  return <canvas className="viewer-canvas conv-viewer__canvas" ref={ref} role="img" aria-label={label} />
}

export function formatBitrate(bps: number): string {
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbit/s` : `${Math.round(bps / 1e3)} kbit/s`
}

function StatsOverlay({ stats }: { stats: ShareStats | null }) {
  return (
    <div className="viewer-stats conv-viewer__stats" data-viewer-stats>
      {stats ? (
        <>
          <span>{Math.round(stats.fps)} fps</span>
          <span>{formatBitrate(stats.bitrate)}</span>
          <span>{stats.dropped} dropped</span>
          <span>
            {stats.width}×{stats.height}
            {stats.layer !== undefined && stats.layer > 0 ? ` (layer ${stats.layer})` : ''}
          </span>
          <span>{stats.keyframes} keyframes</span>
        </>
      ) : (
        <span>Waiting for the first stats report</span>
      )}
    </div>
  )
}

/** The bar between the viewer and the chat: drag, or arrow keys / Home / End. */
function Splitter({ split }: { split: number }) {
  const set = (f: number) => setUi({ viewerSplit: clampSplit(f) })
  const drag = useRef<{ top: number; height: number } | null>(null)
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.parentElement?.getBoundingClientRect()
    if (!box) return
    drag.current = { top: box.top, height: box.height }
    e.currentTarget.setPointerCapture(e.pointerId)
    e.preventDefault()
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (d && d.height > 0) set((e.clientY - d.top) / d.height)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = uiStore.get().viewerSplit
    const step = e.shiftKey ? 0.15 : 0.05
    if (e.key === 'ArrowUp') set(cur - step)
    else if (e.key === 'ArrowDown') set(cur + step)
    else if (e.key === 'Home') set(VIEWER_SPLIT_RANGE[0])
    else if (e.key === 'End') set(VIEWER_SPLIT_RANGE[1])
    else return
    e.preventDefault()
  }
  const pct = Math.round(split * 100)
  return (
    <div
      className="viewer-splitter conv-splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize the screen viewer"
      aria-valuemin={Math.round(VIEWER_SPLIT_RANGE[0] * 100)}
      aria-valuemax={Math.round(VIEWER_SPLIT_RANGE[1] * 100)}
      aria-valuenow={pct}
      aria-valuetext={`Viewer ${pct}% of the height`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={onKeyDown}
    />
  )
}
