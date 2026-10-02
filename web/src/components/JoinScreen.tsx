import { useState } from 'react'
import type { WireServer } from '../net/protocol'

export interface ServerChoice {
  /** Set when a configured server was chosen. */
  id?: string
  /** Set when the user typed an arbitrary address. */
  address?: string
  password?: string
}

interface Props {
  busy: boolean
  error: string | null
  servers: WireServer[]
  allowAny: boolean
  /** Preselected from the URL, for links like ?server=mumble.example.com. */
  initialServerId?: string
  initialAddress?: string
  onJoin: (name: string, server: ServerChoice) => void
}

/**
 * The pre-join screen.
 *
 * It collects one user gesture before anything else happens, because both
 * microphone access and audio playback require one, and it collects the server
 * because the gateway can front more than one.
 *
 * Configured servers are a radio list rather than a dropdown: a dropdown hides
 * the thing you are about to connect to, and the list can show addresses, which
 * is what you need when two entries look similar.
 */
export function JoinScreen({
  busy,
  error,
  servers,
  allowAny,
  initialServerId,
  initialAddress,
  onJoin,
}: Props) {
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'preset' | 'custom'>(
    initialAddress ? 'custom' : 'preset',
  )
  const [selected, setSelected] = useState<string>(
    initialServerId ?? servers[0]?.id ?? '',
  )
  const [address, setAddress] = useState(initialAddress ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const choice = (): ServerChoice =>
    mode === 'preset'
      ? { id: selected }
      : { address: address.trim(), password: password || undefined }

  const canSubmit =
    name.trim().length > 0 &&
    (mode === 'preset' ? selected.length > 0 : address.trim().length > 0)

  return (
    <div className="join">
      <form
        className="join-card join-card-wide"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && canSubmit) onJoin(name.trim(), choice())
        }}
      >
        <h1>Mumble Neo</h1>
        <p>A browser client for Mumble. Pick a server, pick a name, talk.</p>

        {servers.length > 1 && allowAny ? (
          <div className="segmented" role="tablist" aria-label="Server source">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'preset'}
              className={`segmented-item${mode === 'preset' ? ' is-active' : ''}`}
              onClick={() => setMode('preset')}
            >
              Saved
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'custom'}
              className={`segmented-item${mode === 'custom' ? ' is-active' : ''}`}
              onClick={() => setMode('custom')}
            >
              Other server
            </button>
          </div>
        ) : null}

        {mode === 'preset' && servers.length > 1 ? (
          <fieldset className="server-list">
            <legend className="sr-only">Mumble server</legend>
            {servers.map((s) => (
              <label key={s.id} className={`server-option${selected === s.id ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="server"
                  value={s.id}
                  checked={selected === s.id}
                  onChange={() => setSelected(s.id)}
                />
                <span className="server-option-name">{s.name || s.id}</span>
                <span className="server-option-address">{s.address}</span>
              </label>
            ))}
          </fieldset>
        ) : null}

        {mode === 'custom' || servers.length === 0 ? (
          <>
            <label className="field">
              <span>Server address</span>
              <input
                id="server-address"
                name="server-address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="mumble.example.com"
                autoComplete="off"
                spellCheck={false}
                // eslint-disable-next-line jsx-a11y/no-autofocus -- the first
                // field on a form the user came here to fill in.
                autoFocus={servers.length === 0}
              />
            </label>

            <label className="field">
              <span>Password {servers.length === 0 ? '' : '(optional)'}</span>
              <input
                id="server-password"
                name="server-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="leave empty for a public server"
                autoComplete="off"
              />
            </label>

            <label className="checkbox">
              <input
                type="checkbox"
                checked={showPassword}
                onChange={(e) => setShowPassword(e.target.checked)}
              />
              Show password
            </label>
          </>
        ) : null}

        <label className="field">
          <span>Display name</span>
          <input
            id="display-name"
            name="display-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="guest"
            maxLength={32}
            autoComplete="off"
          />
        </label>

        {error ? (
          <p className="join-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="button-primary" type="submit" disabled={busy || !canSubmit}>
          {busy ? 'Connecting…' : 'Join'}
        </button>
      </form>
    </div>
  )
}