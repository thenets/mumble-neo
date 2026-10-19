// Wave 2 (agent 10: UI core) owns this file.
//
// Local volume and local mute for one user, opened from their context menu.
// Local means local: it changes what you hear, nobody else's audio, and is
// remembered by the user's identity fingerprint.

import { useEffect, useRef } from 'react'
import { useUser } from '../state/app'
import { setUi, useUi } from '../state/ui'
import { setLocalVolume, useLocalVolume } from '../settings/localVolumes'

export function LocalVolumePopover() {
  const anchor = useUi((s) => s.volume)
  if (!anchor) return null
  return <Popover session={anchor.session} x={anchor.x} y={anchor.y} />
}

function Popover({ session, x, y }: { session: number; x: number; y: number }) {
  const user = useUser(session)
  const key = user?.fingerprint ?? `session:${session}`
  const v = useLocalVolume(key)
  const ref = useRef<HTMLDivElement>(null)
  const close = () => setUi({ volume: null })

  useEffect(() => {
    if (!user) close()
  }, [user])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLInputElement>('input')?.focus()
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  if (!user) return null
  const pct = Math.round(v.volume * 100)
  // Keep the popover on screen.
  const left = Math.max(8, Math.min(x, window.innerWidth - 268))
  const top = Math.max(8, Math.min(y, window.innerHeight - 150))

  return (
    <div className="volume-popover" ref={ref} role="dialog" aria-label={`Local volume for ${user.name}`} style={{ left, top }}>
      <div className="volume-popover-title">{user.name}</div>
      <label className="volume-row">
        <span className="sr-only">Local volume</span>
        <input
          className="slider"
          type="range"
          min={0}
          max={200}
          step={5}
          value={pct}
          aria-label="Local volume"
          style={{ ['--fill' as string]: `${pct / 2}%` }}
          onChange={(e) => setLocalVolume(key, { volume: Number(e.currentTarget.value) / 100 })}
        />
        <span className="slider-value">{pct}%</span>
      </label>
      <div className="volume-actions">
        <button className="switch" role="switch" aria-checked={v.muted} aria-label="Mute locally" onClick={() => setLocalVolume(key, { muted: !v.muted })} />
        <span>Mute for me</span>
        <span className="spacer" />
        <button className="button-quiet" type="button" onClick={() => setLocalVolume(key, { volume: 1, muted: false })}>
          Reset
        </button>
      </div>
    </div>
  )
}
