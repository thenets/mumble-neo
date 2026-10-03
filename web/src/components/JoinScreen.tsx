import { useRef, useState } from 'react'
import type { WireServer } from '../net/protocol'
import { displayNameOf, type Me } from '../net/auth'
import { initialsFor } from './avatar'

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
  /**
   * The remembered password for a configured server, when the user opted in.
   * Asked only for a server whose passwordRequired is true, so nothing is
   * prefilled into — or later stored from — a server that does not need one.
   */
  rememberedPassword?: (serverId: string) => string
  /** What the gateway said about single sign-on. Absent or mode "off": today's form. */
  me?: Me
  onSignIn?: () => void
  onSignOut?: () => void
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
 *
 * With single sign-on there are two more:
 *
 *  3. A signed-in user's Mumble name is locked to their account by the
 *     gateway, so the name field becomes a statement rather than an input. An
 *     editable field the server then ignores would be a lie.
 *  4. Whether a configured server wants a password is the gateway's call, per
 *     caller (`passwordRequired`). Signed in, the gateway supplies it; as a
 *     guest, the user must. The field is required exactly when that flag is
 *     set; for any other saved server a guest gets it as an optional field.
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
  rememberedPassword,
  me,
  onSignIn,
  onSignOut,
  onJoin,
}: Props) {
  const [name, setName] = useState(initialName ?? '')
  const [picked, setPicked] = useState('')
  const [custom, setCustom] = useState(!!initialAddress)
  const [address, setAddress] = useState(initialAddress ?? '')
  // null until the user types, so the prefill can follow the selected server.
  const [typedPassword, setTypedPassword] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [passwordMissing, setPasswordMissing] = useState(false)
  const passwordRef = useRef<HTMLInputElement | null>(null)

  const ssoOn = !!me && me.mode !== 'off'
  const user = ssoOn && me?.authenticated ? me.user : undefined
  const provider = me?.providerName ?? 'SSO'

  // The requested id wins if it matches a server we actually have; otherwise
  // fall back to the first one. Either way it is recomputed on every render, so
  // a late-arriving list cannot leave it stranded.
  const requested = picked || initialServerId || ''
  const selected = requested && servers.some((s) => s.id === requested)
    ? requested
    : (servers[0]?.id ?? '')
  const selectedServer = servers.find((s) => s.id === selected)

  // With nothing configured, free-form entry is the only option, so do not make
  // the user discover that by clicking a dead tab.
  const useAddress = custom || selected === ''

  // Only an explicit `true` asks for it: an absent flag is an older gateway or
  // SSO off, where configured servers never took a password from the browser.
  const needsPassword = !useAddress && selectedServer?.passwordRequired === true
  // A saved server may still want a password the gateway does not hold: it
  // only stores one when its operator chose to, and otherwise passes on what
  // the browser sends. So a guest is offered the field, empty and optional. A
  // signed-in user is not: the gateway supplies the stored password for them.
  const optionalPassword = !useAddress && !needsPassword && !user

  const password =
    typedPassword ??
    (useAddress
      ? (initialPassword ?? '')
      : needsPassword
        ? (rememberedPassword?.(selected) ?? '')
        : '')

  const choice = (): ServerChoice =>
    useAddress
      ? { address: address.trim(), password: password || undefined }
      : needsPassword
        ? { id: selected, password }
        : optionalPassword
          ? { id: selected, password: password || undefined }
          : { id: selected }

  const joinName = user ? user.username : name.trim()

  const canSubmit =
    joinName.length > 0 &&
    (useAddress ? address.trim().length > 0 : selected.length > 0)

  const pick = (id: string) => {
    setPicked(id)
    // A password typed for one server is not the password for another.
    setTypedPassword(null)
    setPasswordMissing(false)
  }

  const passwordHintId = 'server-password-hint'
  const passwordErrorId = 'server-password-error'

  return (
    <div className="join">
      <form
        className="join-card join-card-wide"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          if (busy || !canSubmit) return
          if (needsPassword && password.length === 0) {
            setPasswordMissing(true)
            passwordRef.current?.focus()
            return
          }
          onJoin(joinName, choice())
        }}
      >
        <h1>Mumble Neo</h1>
        <p>
          {user
            ? 'A browser client for Mumble. Pick a server and talk.'
            : 'A browser client for Mumble. Pick a server, pick a name, talk.'}
        </p>

        {user ? (
          <div className="account-bar">
            <span className="account-avatar" aria-hidden="true">
              {initialsFor(displayNameOf(user))}
            </span>
            <span className="account-who">
              <span className="account-label">Signed in as</span>{' '}
              <strong className="account-name">{displayNameOf(user)}</strong>
            </span>
            <button type="button" className="button-link account-sign-out" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        ) : null}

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
                  onChange={() => pick(s.id)}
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
        ) : null}

        {useAddress || needsPassword || optionalPassword ? (
          <>
            <label className="field">
              <span>{needsPassword ? 'Server password' : 'Password'}</span>
              <input
                ref={passwordRef}
                id="server-password"
                name="server-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => {
                  setTypedPassword(e.target.value)
                  if (e.target.value) setPasswordMissing(false)
                }}
                placeholder={needsPassword ? 'required for guests' : 'leave empty for a public server'}
                autoComplete="off"
                required={needsPassword}
                aria-required={needsPassword || undefined}
                aria-invalid={passwordMissing || undefined}
                aria-describedby={
                  needsPassword
                    ? passwordMissing
                      ? `${passwordErrorId} ${passwordHintId}`
                      : passwordHintId
                    : undefined
                }
              />
            </label>

            {needsPassword ? (
              <p className="field-hint" id={passwordHintId}>
                {ssoOn && !user && onSignIn
                  ? `Guests need the server's password. Signed in with ${provider}, you won't.`
                  : "This server needs its password."}
              </p>
            ) : null}

            {passwordMissing ? (
              <p className="join-error field-error" id={passwordErrorId} role="alert">
                Enter the server password to join as a guest.
              </p>
            ) : null}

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

        {user ? (
          // Not an input: the gateway locks the name to the account, so an
          // editable field would accept a value the server then discards. Plain
          // text in reading order, like the settings page's read-only rows.
          <div className="field">
            <span>Mumble name</span>
            <p className="locked-name" id="locked-name">
              {user.username}
            </p>
            <p className="field-hint">
              Set by {provider} from your account's username. It can't be changed here.
            </p>
          </div>
        ) : (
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
        )}

        {error ? (
          <p className="join-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="button-primary" type="submit" disabled={busy || !canSubmit}>
          {busy ? 'Connecting…' : 'Join'}
        </button>

        {ssoOn && !user && onSignIn ? (
          <>
            <p className="join-divider" aria-hidden="true">
              <span>or</span>
            </p>
            <button type="button" className="button-quiet join-sso" onClick={onSignIn}>
              Sign in with {provider}
            </button>
          </>
        ) : null}
      </form>
    </div>
  )
}
