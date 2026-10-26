// The pre-join screen. It collects one user gesture before anything else
// happens, because microphone access and audio playback both need one, so
// onJoin is called synchronously from the submit handler.
//
// It stays mounted through the connection phases, so a refusal before the
// first sync (wrong password, name taken, unreachable) returns the same form
// with everything still typed in and the error under the field it concerns.
//
// Two layouts over the same state (styles in join.css):
//   ≥ 640px  a Vista task dialog in a glass window on the wallpaper (the app's theme);
//            "Encryption details" opens a second window beside it (wrapping
//            below it when there is no room)
//   < 640px  the phone sign-in on the aurora, full height, 48px fields; encryption
//            details in a bottom sheet
// While the page joins again by itself on load (auto, state/autoJoin.ts) both
// show only "Connecting to <server> as <name>…", the step and Cancel
// (.join-auto); the form, its state kept, comes back if that fails.
// The fixed ids (#display-name, #server-address, #server-password,
// #admin-token, #link-code, #join-error-<field>) are what the browser suites
// drive; only one layout is mounted at a time.

import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ConnectionStatus, ConnectOptions } from '../contracts/engine'
import type { ClientError } from '../contracts/errors'
import { EngineContext } from '../state/engine'
import { useTheme } from '../settings/theme'
import { leave } from '../state/joinMemory'
import { BusyRing, GlassWindow } from '../vista'
import { useNarrow } from './Drawer'
import { EncryptionSheet, EncryptionWindow, ShieldIcon } from './EncryptionDetails'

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
  /** This browser's identity fingerprint, once known (the encryption details read the full identity themselves). */
  fingerprint?: string | undefined
  /** The identity lives in memory only (no IndexedDB): it ends with the page. */
  temporaryIdentity?: boolean | undefined
  /** Running against the scripted fake engine (?fake). */
  fake?: boolean
  /** Joining again by itself on load: only "Connecting to server as name…" and Cancel. */
  auto?: { server: string; name: string } | null
  /** Cancel was pressed (after the engine was told to stop). */
  onCancel?: () => void
  onJoin: (options: ConnectOptions) => void
}

type Field = NonNullable<ClientError['field']>

const PHASE_LABEL: Record<string, string> = {
  'fetching-info': 'Looking up the server…',
  connecting: 'Connecting…',
  authenticating: 'Signing in…',
  syncing: 'Loading channels…',
}

/** Below this width the phone sign-in replaces the dialog. */
const PHONE_MAX = 639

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

/** The 40px task-dialog icon: the app orb with a microphone. */
/** The shield's edge: dark blue on light surfaces, pale blue on dark ones (JoinDark). */
const SHIELD_EDGE = { light: '#1d4f86', dark: '#9fd0ff' } as const

function OrbIcon() {
  return (
    <svg className="join-orb" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <radialGradient id="join-orb-g" cx="35%" cy="28%" r="78%">
          <stop offset="0" stopColor="#f2fdff" />
          <stop offset=".4" stopColor="#46b1ee" />
          <stop offset="1" stopColor="#0a467e" />
        </radialGradient>
      </defs>
      <circle cx="20" cy="20" r="18.5" fill="url(#join-orb-g)" stroke="#06325a" strokeWidth="1" />
      <ellipse cx="20" cy="11" rx="12" ry="6.5" fill="#fff" opacity=".35" />
      <path d={MIC_PATH} fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

const MIC_PATH = 'M20 10.5a3.4 3.4 0 0 0-3.4 3.4v6.2a3.4 3.4 0 0 0 6.8 0v-6.2a3.4 3.4 0 0 0-3.4-3.4zM13.8 19.2a6.2 6.2 0 0 0 12.4 0M20 25.4v3.8M16.6 29.2h6.8'

export function JoinScreen(props: Props) {
  const { status, error, initialAddress, initialName, passwordFor, rememberPassword, onRememberPassword, temporaryIdentity, fake, auto, onCancel, onJoin } =
    props
  const engine = useContext(EngineContext)
  const phone = useNarrow(PHONE_MAX)
  const theme = useTheme()
  const [name, setName] = useState(initialName)
  const [address, setAddress] = useState(initialAddress)
  const [password, setPassword] = useState(() => (rememberPassword ? passwordFor(initialAddress) : ''))
  const [showPassword, setShowPassword] = useState(false)
  const [adminToken, setAdminToken] = useState('')
  const [linkCode, setLinkCode] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [details, setDetails] = useState(false)
  const refs = {
    name: useRef<HTMLInputElement>(null),
    address: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
    linkCode: useRef<HTMLInputElement>(null),
  }
  const detailsButton = useRef<HTMLButtonElement>(null)
  const closeDetails = useCallback(() => setDetails(false), [])

  const busy = status.phase in PHASE_LABEL
  const field = errorField(error)
  const autoOn = Boolean(auto)

  // Put the cursor where the problem is (opening the advanced options first
  // when the link code was refused); after an automatic attempt too, once
  // the form is back.
  useEffect(() => {
    if (!field || autoOn) return
    if (field === 'linkCode') setAdvanced(true)
    // After the advanced fields render.
    const t = setTimeout(() => {
      const el = refs[field].current
      el?.focus()
      el?.select()
    })
    return () => clearTimeout(t)
    // refs are stable; react to a new error (or the form coming back) only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error, autoOn])

  const canSubmit = name.trim().length > 0
  const fieldError = (f: Field) =>
    error && field === f ? (
      <p className="join-error field-error" role="alert" id={`join-error-${f}`}>
        {errorText(error, address)}
      </p>
    ) : null
  const invalid = (f: Field) => (field === f ? { 'aria-invalid': true, 'aria-describedby': `join-error-${f}` } : {})

  const submit = (e: React.FormEvent) => {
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
  }

  const input = phone ? 'v-field v-field--touch join-input' : 'v-field join-input'
  /** A labelled row: label beside the control on the dialog, above it on the phone. */
  const row = (id: string, label: string, control: ReactNode, below?: ReactNode) =>
    phone ? (
      <div className="join-prow">
        <label className="join-plabel" htmlFor={id}>
          {label}
        </label>
        {control}
        {below}
      </div>
    ) : (
      <>
        <label className="join-label" htmlFor={id}>
          {label}:
        </label>
        <div className="join-cell">
          {control}
          {below}
        </div>
      </>
    )

  const nameRow = row(
    'display-name',
    'Display name',
    <input
      ref={refs.name}
      className={input}
      id="display-name"
      name="display-name"
      value={name}
      onChange={(e) => setName(e.target.value)}
      placeholder="guest"
      maxLength={64}
      autoComplete="nickname"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="next"
      autoFocus={!phone}
      disabled={busy}
      {...invalid('name')}
    />,
    fieldError('name'),
  )

  const addressRow = row(
    'server-address',
    'Server address',
    <input
      ref={refs.address}
      className={input}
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
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      inputMode="url"
      enterKeyHint="next"
      disabled={busy}
      {...invalid('address')}
    />,
    <>
      {fieldError('address')}
      {field !== 'address' ? <p className="join-hint">Leave empty to join this page&apos;s server ({location.host}).</p> : null}
    </>,
  )

  const passwordRow = row(
    'server-password',
    'Server password',
    <span className={`${input} v-field--box join-pwbox`} aria-disabled={busy || undefined}>
      <input
        ref={refs.password}
        id="server-password"
        name="server-password"
        type={showPassword ? 'text' : 'password'}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Only if the server asks"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="go"
        disabled={busy}
        {...invalid('password')}
      />
      <button
        type="button"
        className="join-reveal"
        onClick={() => setShowPassword((v) => !v)}
        aria-pressed={showPassword}
        aria-label={showPassword ? 'Hide password' : 'Show password'}
      >
        {showPassword ? 'Hide' : 'Show'}
      </button>
    </span>,
    fieldError('password'),
  )

  const remember = phone ? (
    <label className="join-pcheck">
      <input type="checkbox" checked={rememberPassword} onChange={(e) => onRememberPassword(e.target.checked)} />
      <span className="join-pcheck__box" aria-hidden="true" />
      Remember server password
    </label>
  ) : (
    <label className="v-check join-indent">
      <input type="checkbox" checked={rememberPassword} onChange={(e) => onRememberPassword(e.target.checked)} />
      Remember server password
    </label>
  )

  const advancedToggle = (
    <button
      type="button"
      id="join-advanced-toggle"
      className={`${phone ? 'join-plink' : 'v-expando'} join-quiet`}
      aria-expanded={advanced}
      aria-controls="join-advanced"
      onClick={() => setAdvanced((v) => !v)}
    >
      {phone ? (
        <svg className="join-plink__chev" width="14" height="14" viewBox="0 0 9 9" aria-hidden="true">
          <path d="M1.5 3l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      ) : (
        <span className="v-chev" aria-hidden="true" />
      )}
      {advanced ? 'Hide advanced options' : phone ? 'Advanced options' : 'Show advanced options'}
    </button>
  )

  const advancedFields = advanced ? (
    <div id="join-advanced" className={`${phone ? 'join-pstack' : 'join-grid'} join-advanced v-reveal`}>
      {row(
        'admin-token',
        'Admin bootstrap token',
        <input
          id="admin-token"
          className={input}
          value={adminToken}
          onChange={(e) => setAdminToken(e.target.value)}
          placeholder="Paste the token from the server log"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          disabled={busy}
        />,
        <p className="join-hint">Printed once in the server log on first start. The first identity to present it becomes admin.</p>,
      )}
      {row(
        'link-code',
        'Account link code',
        <input
          ref={refs.linkCode}
          id="link-code"
          className={input}
          value={linkCode}
          onChange={(e) => setLinkCode(e.target.value)}
          placeholder="Paste a link code"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          disabled={busy}
          {...invalid('linkCode')}
        />,
        <>
          {fieldError('linkCode')}
          <p className="join-hint">From another browser of yours (Identity, “Link a browser”), to sign this one in to the same account.</p>
        </>,
      )}
    </div>
  ) : null

  const notes = (
    <>
      {error && !field ? (
        <p className="join-error" role="alert">
          {errorText(error, address)}
        </p>
      ) : null}
      {temporaryIdentity ? (
        <p className="join-note join-temporary" role="note">
          Temporary identity: this browser cannot store one (private mode or blocked storage), so you will be a new user after
          closing this page. Registration and admin rights will not carry over.
        </p>
      ) : null}
      {fake ? <p className="join-hint join-fake">Demo mode: a scripted fake server, nothing leaves this page.</p> : null}
    </>
  )

  const progress = busy ? (
    <span className="join-status" role="status">
      <BusyRing />
      {PHASE_LABEL[status.phase] ?? 'Connecting…'}
    </span>
  ) : null

  // Stopping by hand also keeps the next load on this form (state/joinMemory.ts).
  const cancel = () => {
    if (engine) leave(engine)
    onCancel?.()
  }

  if (auto) {
    // Joining again by itself: who, where, how far, and the way out. The
    // form (state kept) comes back if it fails or is cancelled.
    const what = (
      <>
        Connecting to <span className="join-auto__what">{auto.server}</span> as <span className="join-auto__what">{auto.name}</span>…
      </>
    )
    // The phone keeps the app name as its heading.
    const headline = phone ? <h2 className="join-auto__title">{what}</h2> : <h1 className="v-instruction join-auto__title">{what}</h1>
    const step = (
      <span className="join-status" role="status">
        <BusyRing />
        {PHASE_LABEL[status.phase] ?? 'Connecting…'}
      </span>
    )
    if (phone) {
      return (
        <div className={`join-phone v-${theme} v-touch`}>
          <header className="join-hero">
            <div className="join-logo" aria-hidden="true">
              <div className="join-logo__in">
                <svg width="60" height="60" viewBox="0 0 40 40" aria-hidden="true">
                  <path d={MIC_PATH} fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
            </div>
            <h1>Mumble Neo</h1>
          </header>
          <div className="join-pform join-auto" aria-busy="true">
            {headline}
            {step}
            <button type="button" className="v-btn v-btn--touch join-pconnect join-auto__cancel" onClick={cancel}>
              Cancel
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="join-desk">
        <GlassWindow className="join-win join-main" title="Connect to Mumble Neo" captions={['close']}>
          <div className="join-form join-auto" aria-busy="true">
            <div className="join-body">
              <OrbIcon />
              <div className="join-content">
                {headline}
                <p className="join-lede">Joining again with what this browser remembers. Cancel to change the name, the server or the password.</p>
                {step}
              </div>
            </div>
            <div className="join-foot join-foot--end">
              <button className="v-btn v-btn--default join-auto__cancel" type="button" onClick={cancel} autoFocus>
                Cancel
              </button>
            </div>
          </div>
        </GlassWindow>
      </div>
    )
  }

  if (phone) {
    return (
      <div className={`join-phone v-${theme} v-touch`}>
        <header className="join-hero" inert={details}>
          <div className="join-logo" aria-hidden="true">
            <div className="join-logo__in">
              <svg width="60" height="60" viewBox="0 0 40 40" aria-hidden="true">
                <path d={MIC_PATH} fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
          </div>
          <h1>Mumble Neo</h1>
        </header>
        <form className="join-pform" noValidate aria-busy={busy} onSubmit={submit} inert={details}>
          {nameRow}
          {addressRow}
          {passwordRow}
          {remember}
          {advancedToggle}
          {advancedFields}
          {notes}
          <button className="v-btn v-btn--blue v-btn--touch join-pconnect" type="submit" disabled={busy || !canSubmit}>
            Connect
          </button>
          {busy ? (
            <div className="join-pbusy">
              {progress}
              <button type="button" className="join-plink" onClick={cancel}>
                Cancel
              </button>
            </div>
          ) : null}
          <button ref={detailsButton} type="button" className="join-plink join-plink--center join-quiet" aria-haspopup="dialog" onClick={() => setDetails(true)}>
            <ShieldIcon size={18} stroke={SHIELD_EDGE[theme]} />
            Encryption details
          </button>
        </form>
        <EncryptionSheet open={details} onClose={closeDetails} returnFocus={detailsButton} />
      </div>
    )
  }

  return (
    <div className="join-desk">
      <GlassWindow className="join-win join-main" title="Connect to Mumble Neo" captions={['close']}>
        <form className="join-form" noValidate aria-busy={busy} onSubmit={submit}>
          <div className="join-body">
            <OrbIcon />
            <div className="join-content">
              <div>
                <h1 className="v-instruction">Pick a name and talk</h1>
                <p className="join-lede">Voice chat in the browser. Your identity is a key kept in this browser, so there is no account or password to create.</p>
              </div>
              <div className="join-grid">
                {nameRow}
                {addressRow}
                {passwordRow}
              </div>
              {remember}
              <div>
                {advancedToggle}
                {advancedFields}
              </div>
              {notes}
            </div>
          </div>
          <div className="join-foot">
            <ShieldIcon stroke={SHIELD_EDGE[theme]} />
            <button
              ref={detailsButton}
              type="button"
              className="v-expando join-enc-toggle join-quiet"
              aria-expanded={details}
              onClick={() => setDetails((v) => !v)}
            >
              {details ? 'Hide encryption details' : 'Encryption details'}
            </button>
            <span className="join-foot__spacer" />
            {progress}
            <button className="v-btn v-btn--default" type="submit" disabled={busy || !canSubmit}>
              Connect
            </button>
            <button className="v-btn" type="button" disabled={!busy} onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      </GlassWindow>
      {details ? (
        <EncryptionWindow
          onClose={() => {
            setDetails(false)
            detailsButton.current?.focus({ preventScroll: true })
          }}
        />
      ) : null}
    </div>
  )
}
