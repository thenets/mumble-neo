// Wave 2 (agent 10: UI core) owns this file. Wave 0 reduced it to the new
// connect options (address, password, name, identity) so the app builds;
// Wave 2 finishes it (saved addresses, /api/v1/info preview, field focus).

import { useRef, useState } from 'react'
import type { ConnectOptions } from '../contracts/engine'
import type { ClientError } from '../contracts/errors'

interface Props {
  busy: boolean
  /** The last connection failure; `field` decides which input it is shown under. */
  error: ClientError | null
  /** Prefilled server address (host:port); empty means this page's own host. */
  initialAddress?: string
  initialName?: string
  initialPassword?: string
  /** This browser's identity fingerprint, once known. */
  fingerprint?: string
  onJoin: (options: ConnectOptions) => void
}

/**
 * The pre-join screen.
 *
 * It collects one user gesture before anything else happens, because both
 * microphone access and audio playback require one.
 */
export function JoinScreen({ busy, error, initialAddress, initialName, initialPassword, fingerprint, onJoin }: Props) {
  const [name, setName] = useState(initialName ?? '')
  const [address, setAddress] = useState(initialAddress ?? '')
  const [password, setPassword] = useState(initialPassword ?? '')
  const [showPassword, setShowPassword] = useState(false)
  const [adminToken, setAdminToken] = useState('')
  const [linkCode, setLinkCode] = useState('')
  const nameRef = useRef<HTMLInputElement | null>(null)

  const canSubmit = name.trim().length > 0
  const fieldError = (field: NonNullable<ClientError['field']>) =>
    error?.field === field ? (
      <p className="join-error field-error" role="alert">
        {error.message}
      </p>
    ) : null

  return (
    <div className="join">
      <form
        className="join-card join-card-wide"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          if (busy) return
          if (!canSubmit) {
            nameRef.current?.focus()
            return
          }
          const options: ConnectOptions = { name: name.trim() }
          if (address.trim()) options.address = address.trim()
          if (password) options.password = password
          if (adminToken.trim()) options.adminToken = adminToken.trim()
          if (linkCode.trim()) options.linkCode = linkCode.trim()
          onJoin(options)
        }}
      >
        <h1>Mumble Neo</h1>
        <p>Voice chat in the browser. Pick a name and talk.</p>

        <label className="field">
          <span>Server address</span>
          <input
            id="server-address"
            name="server-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={typeof location !== 'undefined' ? location.host : 'host:8443'}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error?.field === 'address' || undefined}
          />
        </label>
        {fieldError('address')}

        <label className="field">
          <span>Display name</span>
          <input
            ref={nameRef}
            id="display-name"
            name="display-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="guest"
            maxLength={64}
            autoComplete="off"
            autoFocus
            aria-invalid={error?.field === 'name' || undefined}
          />
        </label>
        {fieldError('name')}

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
            aria-invalid={error?.field === 'password' || undefined}
          />
        </label>
        {fieldError('password')}

        <label className="checkbox">
          <input type="checkbox" checked={showPassword} onChange={(e) => setShowPassword(e.target.checked)} />
          Show password
        </label>

        <details className="join-advanced">
          <summary>Admin token or account link code</summary>
          <label className="field">
            <span>Admin bootstrap token</span>
            <input
              id="admin-token"
              value={adminToken}
              onChange={(e) => setAdminToken(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>Account link code</span>
            <input
              id="link-code"
              value={linkCode}
              onChange={(e) => setLinkCode(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error?.field === 'linkCode' || undefined}
            />
          </label>
          {fieldError('linkCode')}
        </details>

        {error && !error.field ? (
          <p className="join-error" role="alert">
            {error.message}
          </p>
        ) : null}

        <button className="button-primary" type="submit" disabled={busy || !canSubmit}>
          {busy ? 'Connecting…' : 'Join'}
        </button>

        {fingerprint ? (
          <p className="field-hint join-identity" title={fingerprint}>
            Identity <code>{fingerprint.slice(0, 16)}…</code>
          </p>
        ) : null}
      </form>
    </div>
  )
}
