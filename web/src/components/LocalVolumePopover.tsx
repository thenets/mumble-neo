// Local volume and local mute for one user, opened from their context menu:
// their voice, or (share) the audio of their screen share, which has its own
// volume so a loud video can be turned down without turning the person down.
// Local means local: it changes what you hear, nobody else's audio, and is
// remembered by the user's identity fingerprint.

import { useEffect, useRef } from 'react'
import { useUser } from '../state/app'
import { setUi, useUi } from '../state/ui'
import { setLocalVolume, shareVolumes, useLocalVolume, volumeKey } from '../settings/localVolumes'

export function LocalVolumePopover() {
  const anchor = useUi((s) => s.volume)
  if (!anchor) return null
  return <Popover session={anchor.session} x={anchor.x} y={anchor.y} share={anchor.share ?? false} />
}

function Popover({ session, x, y, share }: { session: number; x: number; y: number; share: boolean }) {
  const user = useUser(session)
  const key = volumeKey(user ?? { session })
  const voice = useLocalVolume(key)
  const shared = shareVolumes.use(key)
  const v = share ? shared : voice
  const set = share ? shareVolumes.set : setLocalVolume
  const what = share ? 'Screen audio volume' : 'Local volume'
  const ref = useRef<HTMLDivElement>(null)
  const close = () => setUi({ volume: null })

  useEffect(() => {
    if (!user || (share && !user.screenShare)) close()
  }, [user, share])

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
    <div className="volume-popover" ref={ref} role="dialog" aria-label={`${what} for ${user.name}`} style={{ left, top }}>
      <div className="volume-popover-title">
        {user.name}
        {share ? <span className="volume-popover-sub"> · screen audio</span> : null}
      </div>
      <label className="volume-row">
        <span className="sr-only">{what}</span>
        <input
          className="slider"
          type="range"
          min={0}
          max={200}
          step={5}
          value={pct}
          aria-label={what}
          style={{ ['--fill' as string]: `${pct / 2}%` }}
          onChange={(e) => set(key, { volume: Number(e.currentTarget.value) / 100 })}
        />
        <span className="slider-value">{pct}%</span>
      </label>
      <div className="volume-actions">
        <button
          className="switch"
          role="switch"
          aria-checked={v.muted}
          aria-label={share ? 'Mute screen audio locally' : 'Mute locally'}
          onClick={() => set(key, { muted: !v.muted })}
        />
        <span>Mute for me</span>
        <span className="spacer" />
        <button className="button-quiet" type="button" onClick={() => set(key, { volume: 1, muted: false })}>
          Reset
        </button>
      </div>
    </div>
  )
}
