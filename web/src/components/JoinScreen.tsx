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
  /** Prefilled from the remembered display name. */
  initialName?: string
  /** Prefilled when the user opted into remembering this server's password. */
  initialPassword?: string
  onJoin: (name: string, server: ServerChoice) => void
}

/**
 * The pre-join screen.
 *
 * It collects one user gesture before anything else happens, because both
 * microphone access and audio playback require one, and it collects the server
 * because the gateway can front more than one.
 *
 * Two rules earn their comments, because getting either wrong makes the Join
 * button permanently dead with no way for the user to tell why:
 *
 *  1. The chosen server is *derived*, never stored. The server list arrives
 *     asynchronously, so a value captured in useState during the first render
 *     is empty forever and the form never becomes submittable.
 *  2. The free-form option is always reachable when the gateway allows it,
 *     even when only one server is configured. Hiding the toggle would leave a
 *     single-server gateway unable to reach anything else.
 */
export function JoinScreen({
  busy,
  error,
  servers,
  allowAny,
  initialServerId,
  initialAddress,
  initialName,
  initialPassword,
  onJoin,
}: Props) {
  const [name, setName] = useState(initialName ?? '')
  const [picked, setPicked] = useState('')
  const [custom, setCustom] = useState(!!initialAddress)
  const [address, setAddress] = useState(initialAddress ?? '')
  const [password, setPassword] = useState(initialPassword ?? '')
  const [showPassword, setShowPassword] = useState(false)

  // The requested id wins if it matches a server we actually have; otherwise
  // fall back to the first one. Either way it is recomputed on every render, so
  // a late-arriving list cannot leave it stranded.
  const requested = picked || initialServerId || ''
  const selected = requested && servers.some((s) => s.id === requested)
    ? requested
    : (servers[0]?.id ?? '')

  // With nothing configured, free-form entry is the only option, so do not make
  // the user discover that by clicking a dead tab.
  const useAddress = custom || selected === ''

  const choice = (): ServerChoice =>
    useAddress
      ? { address: address.trim(), password: password || undefined }
      : // A saved server may still need a password: the gateway only stores
        // one when its operator chose to, and otherwise uses this.
        { id: selected, password: password || undefined }

  const canSubmit =
    name.trim().length > 0 &&
    (useAddress ? address.trim().length > 0 : selected.length > 0)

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

        {allowAny ? (
          <div className="segmented" role="tablist" aria-label="Server source">
            <button
              type="button"
              role="tab"
              aria-selected={!useAddress}
              className={`segmented-item${!useAddress ? ' is-active' : ''}`}
              onClick={() => setCustom(false)}
              disabled={servers.length === 0}
            >
              Saved
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={useAddress}
              className={`segmented-item${useAddress ? ' is-active' : ''}`}
              onClick={() => setCustom(true)}
            >
              Other server
            </button>
          </div>
        ) : null}

        {!useAddress && servers.length > 1 ? (
          <fieldset className="server-list">
            <legend className="sr-only">Mumble server</legend>
            {servers.map((s) => (
              <label
                key={s.id}
                className={`server-option${selected === s.id ? ' is-selected' : ''}`}
              >
                <input
                  type="radio"
                  name="server"
                  value={s.id}
                  checked={selected === s.id}
                  onChange={() => setPicked(s.id)}
                />
                <span className="server-option-name">{s.name || s.id}</span>
                <span className="server-option-address">{s.address}</span>
              </label>
            ))}
          </fieldset>
        ) : null}

        {!useAddress && servers.length === 1 ? (
          // One server and no choice to make: say where we are going rather than
          // leaving the user to guess.
          <p className="server-note">
            Connecting to <strong>{servers[0]?.name || servers[0]?.address}</strong>
            {servers[0]?.address && servers[0]?.address !== servers[0]?.name ? (
              <span className="server-note-address"> · {servers[0]?.address}</span>
            ) : null}
          </p>
        ) : null}

        {useAddress ? (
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
                autoFocus
              />
            </label>

          </>
        ) : null}

        <label className="field">
          <span>Password</span>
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
            autoFocus={!useAddress}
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