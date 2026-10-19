// The pre-join screen. It collects one user gesture before anything else
// happens, because microphone access and audio playback both need one, so
// onJoin is called synchronously from the submit handler.
//
// It stays mounted through the connection phases, so a refusal before the
// first sync (wrong password, name taken, unreachable) returns the same form
// with everything still typed in and the error under the field it concerns.

import { useEffect, useRef, useState } from 'react'
import type { ConnectionStatus, ConnectOptions } from '../contracts/engine'
import type { ClientError } from '../contracts/errors'

interface Props {
  status: ConnectionStatus
  /** The last connection failure; `field` decides which input shows it. */
  error: ClientError | null
  initialAddress: string
  initialName: string
  /** Look up a remembered password for an address. */
  passwordFor: (address: string) => string
  rememberPassword: boolean
  onRememberPassword: (v: boolean) => void
  /** This browser's identity fingerprint, once known. */
  fingerprint?: string | undefined
  /** The identity lives in memory only (no IndexedDB): it ends with the page. */
  temporaryIdentity?: boolean | undefined
  /** Running against the scripted fake engine. */
  fake?: boolean
  onJoin: (options: ConnectOptions) => void
}

type Field = NonNullable<ClientError['field']>

const PHASE_LABEL: Record<string, string> = {
  'fetching-info': 'Looking up the server…',
  connecting: 'Connecting…',
  authenticating: 'Signing in…',
  syncing: 'Loading channels…',
}

/** The field an error belongs to (the contract leaves some unset). */
export function errorField(e: ClientError | null): Field | null {
  if (!e) return null
  if (e.field) return e.field
  if (e.code === 'unreachable' || e.code === 'cert-untrusted') return 'address'
  return null
}

function errorText(e: ClientError, address: string): string {
  if (e.code === 'banned' && e.banExpires) return `${e.message} The ban ends ${new Date(e.banExpires).toLocaleString()}.`
  if (e.code === 'cert-untrusted') {
    const host = address || location.host
    return `${e.message} Open https://${host} in this browser once and accept its certificate, then try again.`
  }
  return e.message
}

export function JoinScreen(props: Props) {
  const { status, error, initialAddress, initialName, passwordFor, rememberPassword, onRememberPassword, fingerprint, temporaryIdentity, fake, onJoin } = props
  const [name, setName] = useState(initialName)
  const [address, setAddress] = useState(initialAddress)
  const [password, setPassword] = useState(() => (rememberPassword ? passwordFor(initialAddress) : ''))
  const [showPassword, setShowPassword] = useState(false)
  const [adminToken, setAdminToken] = useState('')
  const [linkCode, setLinkCode] = useState('')
  const refs = {
    name: useRef<HTMLInputElement>(null),
    address: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
    linkCode: useRef<HTMLInputElement>(null),
  }
  const advancedRef = useRef<HTMLDetailsElement>(null)

  const busy = status.phase in PHASE_LABEL
  const field = errorField(error)

  // Put the cursor where the problem is.
  useEffect(() => {
    if (!field) return
    if (field === 'linkCode' && advancedRef.current) advancedRef.current.open = true
    const el = refs[field].current
    el?.focus()
    el?.select()
    // refs are stable; react to a new error only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error])

  const canSubmit = name.trim().length > 0
  const fieldError = (f: Field) =>
    error && field === f ? (
      <p className="join-error field-error" role="alert" id={`join-error-${f}`}>
        {errorText(error, address)}
      </p>
    ) : null
  const invalid = (f: Field) => (field === f ? { 'aria-invalid': true, 'aria-describedby': `join-error-${f}` } : {})

  return (
    <div className="join">
      <form
        className="join-card join-card-wide"
        noValidate
        aria-busy={busy}
        onSubmit={(e) => {
          e.preventDefault()
          if (busy) return
          if (!canSubmit) {
            refs.name.current?.focus()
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
          <span>Display name</span>
          <input
            ref={refs.name}
            id="display-name"
            name="display-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="guest"
            maxLength={64}
            autoComplete="nickname"
            autoFocus
            disabled={busy}
            {...invalid('name')}
          />
        </label>
        {fieldError('name')}

        <label className="field">
          <span>Server address</span>
          <input
            ref={refs.address}
            id="server-address"
            name="server-address"
            value={address}
            onChange={(e) => {
              const next = e.target.value
              setAddress(next)
              if (rememberPassword) setPassword(passwordFor(next.trim()))
            }}
            placeholder={location.host}
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            disabled={busy}
            {...invalid('address')}
          />
        </label>
        {fieldError('address')}
        {field !== 'address' ? <p className="field-hint">Leave empty to join this page&apos;s server ({location.host}).</p> : null}

        <label className="field">
          <span>Server password</span>
          <span className="field-row">
            <input
              ref={refs.password}
              id="server-password"
              name="server-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="leave empty for a public server"
              autoComplete="off"
              disabled={busy}
              {...invalid('password')}
            />
            <button
              type="button"
              className="field-button"
              onClick={() => setShowPassword((v) => !v)}
              aria-pressed={showPassword}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
            >
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </span>
        </label>
        {fieldError('password')}

        <label className="checkbox">
          <input type="checkbox" checked={rememberPassword} onChange={(e) => onRememberPassword(e.target.checked)} />
          Remember the password in this browser
        </label>

        <details className="join-advanced" ref={advancedRef}>
          <summary>Admin token or account link code</summary>
          <label className="field">
            <span>Admin bootstrap token</span>
            <input id="admin-token" value={adminToken} onChange={(e) => setAdminToken(e.target.value)} autoComplete="off" spellCheck={false} disabled={busy} />
          </label>
          <p className="field-hint">Printed once in the server log on first start. The first identity to present it becomes admin.</p>
          <label className="field">
            <span>Account link code</span>
            <input
              ref={refs.linkCode}
              id="link-code"
              value={linkCode}
              onChange={(e) => setLinkCode(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              {...invalid('linkCode')}
            />
          </label>
          {fieldError('linkCode')}
          <p className="field-hint">From another browser of yours (Identity, “Link a browser”), to sign this one in to the same account.</p>
        </details>

        {error && !field ? (
          <p className="join-error" role="alert">
            {errorText(error, address)}
          </p>
        ) : null}

        <button className="button-primary" type="submit" disabled={busy || !canSubmit}>
          {busy ? (PHASE_LABEL[status.phase] ?? 'Connecting…') : 'Join'}
        </button>

        <p className="field-hint join-identity" title={fingerprint}>
          {fingerprint ? (
            <>
              Identity <code>{fingerprint.slice(0, 16)}…</code> · kept in this browser only
            </>
          ) : (
            'Creating this browser’s identity…'
          )}
        </p>
        {temporaryIdentity ? (
          <p className="field-hint join-temporary" role="note">
            Temporary identity: this browser cannot store one (private mode or blocked storage), so you will be a new
            user after closing this page. Registration and admin rights will not carry over.
          </p>
        ) : null}
        {fake ? <p className="field-hint join-fake">Demo mode: a scripted fake server, nothing leaves this page.</p> : null}
      </form>
    </div>
  )
}
