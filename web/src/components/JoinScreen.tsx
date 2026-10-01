import { useState } from 'react'

interface Props {
  busy: boolean
  error: string | null
  onJoin: (name: string) => void
}

/**
 * The pre-join screen.
 *
 * It exists to collect one user gesture before anything else happens, because
 * both microphone access and audio playback require one. Asking for both at once
 * is the difference between a click and a permission dialog nobody understands.
 */
export function JoinScreen({ busy, error, onJoin }: Props) {
  const [name, setName] = useState('')

  return (
    <div className="join">
      <form
        className="join-card"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) onJoin(name.trim())
        }}
      >
        <h1>Mumble Neo</h1>
        <p>A browser client for Mumble. Pick a name to join the channel.</p>

        <label className="field">
          <span>Display name</span>
          <input
            id="display-name"
            name="display-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="guest"
            maxLength={32}
            autoFocus
            autoComplete="off"
          />
        </label>

        <label className="checkbox">
          <input type="checkbox" defaultChecked readOnly />
          Use my microphone
        </label>

        {error ? <p style={{ color: 'var(--danger)' }}>{error}</p> : null}

        <button className="button-primary" type="submit" disabled={busy}>
          {busy ? 'Connecting…' : 'Join'}
        </button>
      </form>
    </div>
  )
}
