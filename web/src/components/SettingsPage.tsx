import { useCallback, useEffect, useRef, useState } from 'react'
import type { Settings, MicMode } from '../settings/store'
import { displayNameOf, type AuthUser, type Me } from '../net/auth'
import { LEVEL_MAX_DB, LEVEL_MIN_DB, fractionToDb, dbToFraction, type VadState } from '../settings/vad'

interface CommonProps {
  settings: Settings
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Settings page.
 *
 * A full-surface page: the channel rail and the member roster are both absent,
 * and the left column becomes a table of contents for the sections themselves.
 * The voice bar stays, because connection state and mic controls are not
 * channel context.
 *
 * Rows are grouped by cost rather than by feature. Everything here binds to
 * something real — see web/src/settings/store.ts for the shape and
 * web/src/settings/vad.ts for the gate.
 * ═══════════════════════════════════════════════════════════════════════════ */

const SECTIONS = [
  { id: 'profile', label: 'Profile' },
  { id: 'voice', label: 'Voice' },
  { id: 'text', label: 'Text & chat' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'connection', label: 'Connection' },
] as const

/*
 * Account comes first when single sign-on is on: it decides who you are before
 * anything in Profile does. With SSO off there is no account, and the section
 * is not rendered at all — not as an empty card, not in the table of contents.
 */
const ACCOUNT_SECTION = { id: 'account', label: 'Account' } as const
const SECTIONS_WITH_ACCOUNT = [ACCOUNT_SECTION, ...SECTIONS] as const

interface Props extends CommonProps {
  /** Session-owned values, read rather than stored. */
  transport: string
  audioSlots: number
  connected: boolean
  rttMs?: number
  servers: { id: string; name: string; address: string }[]
  vad: VadState
  micMode: MicMode
  onOpenDiagnostics: () => void
  onForgetServers: () => void
  onReset: () => void
  onClose: () => void
  /** What the gateway said about single sign-on; absent or "off" hides Account. */
  me?: Me
  onSignIn?: () => void
  onSignOut?: () => void
}

export function SettingsPage({
  settings,
  set,
  transport,
  audioSlots,
  connected,
  rttMs,
  servers,
  vad,
  micMode,
  onOpenDiagnostics,
  onForgetServers,
  onReset,
  onClose,
  me,
  onSignIn,
  onSignOut,
}: Props) {
  const ssoOn = !!me && me.mode !== 'off'
  const user = ssoOn && me?.authenticated ? me.user : undefined
  const sections = ssoOn ? SECTIONS_WITH_ACCOUNT : SECTIONS
  const section = useTocSection(sections.map((s) => s.id))

  return (
    <div className="settings-layout">
      <nav className="toc" aria-label="Settings sections">
        <div className="toc-header">Sections</div>
        <div className="toc-scroll">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`toc-item${section.active === s.id ? ' is-active' : ''}`}
              aria-current={section.active === s.id ? 'true' : undefined}
              onClick={() => section.goTo(s.id)}
            >
              <span className="toc-item-name">{s.label}</span>
              <span className="toc-count">
                {s.id === 'account'
                  ? accountRowCount(user)
                  : s.id === 'voice' ? 8 : s.id === 'profile' ? 3 : 4}
              </span>
            </button>
          ))}
        </div>
      </nav>

      <main className="main">
        <div className="main-header">
          <span className="name">Settings</span>
          <span className="spacer"></span>
          <span className="topic">Saved to this browser</span>
          <button className="control" onClick={onClose} aria-label="Back to conversation" title="Back to conversation">
            ✕
          </button>
        </div>

        <div className="settings-scroll" ref={section.scrollerRef}>
          <div className="settings">
            {/* Nothing in this app persists today, so the page says where state
                actually lives rather than implying an account. */}
            <div className="local-note">
              <span aria-hidden="true">ℹ️</span>
              {ssoOn && me ? (
                // With SSO on there *is* an account, so the old wording would
                // now be false. Preferences still never reach it.
                <span>
                  <strong>These settings live in this browser only.</strong> Your account comes from{' '}
                  {me.providerName}, but none of the preferences below are saved to it. Clearing site
                  data resets them.
                </span>
              ) : (
                <span>
                  <strong>These settings live in this browser only.</strong> Mumble Neo stores nothing on
                  the server and reads no account. Clearing site data resets everything below.
                </span>
              )}
            </div>

            {ssoOn && me ? (
              <AccountSection
                providerName={me.providerName}
                user={user}
                onSignIn={onSignIn}
                onSignOut={onSignOut}
              />
            ) : null}
            <ProfileSection settings={settings} set={set} servers={servers} lockedName={user?.username} />
            <VoiceSection settings={settings} set={set} vad={vad} micMode={micMode} />
            <TextSection settings={settings} set={set} />
            <AppearanceSection settings={settings} set={set} />
            <ConnectionSection
              transport={transport}
              audioSlots={audioSlots}
              connected={connected}
              rttMs={rttMs}
              onOpenDiagnostics={onOpenDiagnostics}
              onForgetServers={onForgetServers}
              onReset={onReset}
            />
          </div>
        </div>
      </main>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────── table of contents */

/**
 * Which section is in view, and jumping to one.
 *
 * Positions come from getBoundingClientRect rather than offsetTop because the
 * section cards are inside a scroll container whose ancestors are all static,
 * so offsetTop would be measured against the body and every jump would land
 * too low. scrollTop rather than scrollIntoView because the latter scrolls
 * ancestors too, including the shell.
 */
function useTocSection(ids: readonly string[]) {
  const [active, setActive] = useActiveSection(ids)
  const scrollerRef = useRef<HTMLDivElement | null>(null)

  const goTo = useCallback((id: string) => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const target = document.getElementById(`section-${id}`)
    if (!target) return
    const top =
      target.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop
    scroller.scrollTo({ top: Math.max(0, top - 24) })
    setActive(id)
  }, [setActive])

  return { active, goTo, scrollerRef }
}

function useActiveSection(ids: readonly string[]) {
  const [active, setActive] = useState<string>(ids[0] ?? '')
  // ids is a module-level constant, so depending on it directly would be a new
  // array identity on every render and the listener would be re-bound each time.
  const key = ids.join('|')
  useEffect(() => {
    const list = key.split('|')
    const scroller = document.querySelector<HTMLDivElement>('.settings-scroll')
    if (!scroller) return
    let queued = false
    const onScroll = () => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
        let current = list[0] ?? ''
        for (const id of list) {
          const el = document.getElementById(`section-${id}`)
          if (!el) continue
          const top =
            el.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop
          if (top <= scroller.scrollTop + 96) current = id
        }
        setActive(atBottom ? (list[list.length - 1] ?? current) : current)
      })
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [key])
  return [active, setActive] as const
}

/* ────────────────────────────────────────────────────────────────── Profile -- */

function ProfileSection({
  settings,
  set,
  servers,
  lockedName,
}: CommonProps & { servers: Props['servers']; lockedName?: string }) {
  return (
    <Section
      id="profile"
      title="Profile"
      desc="Who you are when you join. Both of these are remembered across reloads."
    >
      <Row
        label="Display name"
        hint={
          lockedName
            ? `Used only when you join as a guest. Signed in, you are always ${lockedName}.`
            : 'Shown in the roster and on every message you send.'
        }
      >
        <input
          className="field-input"
          type="text"
          value={settings.displayName}
          placeholder="guest"
          aria-label="Display name"
          onChange={(e) => set('displayName', e.currentTarget.value.slice(0, 64))}
        />
      </Row>

      <Row
        label="Default server"
        hint="Preselects this server on the join screen. Ask every time if you move between servers."
      >
        <select
          className="field-select"
          aria-label="Default server"
          value={settings.defaultServerId}
          onChange={(e) => set('defaultServerId', e.currentTarget.value)}
        >
          <option value="">Ask every time</option>
          {servers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.address})
            </option>
          ))}
        </select>
      </Row>

      <Row
        label="Remember server password"
        hint="Stores the password in this browser so you are not prompted each visit. Leave off on a shared machine."
      >
        <Switch
          checked={settings.rememberPassword}
          label="Remember server password"
          onChange={(v) => set('rememberPassword', v)}
        />
      </Row>
    </Section>
  )
}

/* ────────────────────────────────────────────────────────────────── Account -- */

function accountRowCount(user: AuthUser | undefined): number {
  if (!user) return 1
  return 3 + (user.email ? 1 : 0)
}

/**
 * Who the gateway says you are.
 *
 * Every value is read-only and plain text, for the same reason Transport is:
 * the identity provider owns them, and a disabled input would only invite the
 * question the hint already answers.
 */
function AccountSection({
  providerName,
  user,
  onSignIn,
  onSignOut,
}: {
  providerName: string
  user?: AuthUser
  onSignIn?: () => void
  onSignOut?: () => void
}) {
  if (!user) {
    return (
      <Section
        id="account"
        title="Account"
        desc={`You joined as a guest. Signing in with ${providerName} gives you the same name on every visit.`}
      >
        <Row
          label="Not signed in"
          hint="Signed in, your Mumble name comes from your account and servers that ask guests for a password let you straight in."
        >
          <button className="button-primary" type="button" onClick={onSignIn}>
            Sign in with {providerName}
          </button>
        </Row>
      </Section>
    )
  }

  const groups = user.groups ?? []
  return (
    <Section
      id="account"
      title="Account"
      desc={`Signed in with ${providerName}. These come from your account and are changed there, not here.`}
    >
      <Row readOnly tag={providerName} label="Name" hint="How your account names you.">
        <span className="readonly-value is-wrapping">{displayNameOf(user)}</span>
      </Row>

      <Row
        readOnly
        tag={providerName}
        label="Username"
        hint="Your name on the Mumble server. Locked to your account, so it is the same on every visit."
      >
        <span className="readonly-value is-wrapping">{user.username}</span>
      </Row>

      {user.email ? (
        <Row readOnly tag={providerName} label="Email" hint="Not sent to the Mumble server.">
          <span className="readonly-value is-wrapping">{user.email}</span>
        </Row>
      ) : null}

      <Row
        readOnly
        tag={providerName}
        label="Groups"
        hint="Sent to this gateway's servers as access tokens, so channel permissions can use #group."
      >
        {groups.length > 0 ? (
          <ul className="account-groups" aria-label="Groups">
            {groups.map((g) => (
              <li key={g} className="account-group">
                {g}
              </li>
            ))}
          </ul>
        ) : (
          <span className="readonly-value">none</span>
        )}
      </Row>

      <div className="card-actions">
        <button className="button-quiet" type="button" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    </Section>
  )
}

/* ──────────────────────────────────────────────────────────────────── Voice -- */

const MIC_MODES: { value: MicMode; label: string; hint: string }[] = [
  {
    value: 'vad',
    label: 'Voice activity',
    hint: 'The mic opens as soon as your voice passes the threshold below, and closes again after the silence you choose.',
  },
  {
    value: 'ptt',
    label: 'Push to talk',
    hint: 'The mic stays closed until you hold the key. Nothing you say reaches the server otherwise.',
  },
  {
    value: 'ptt-mute',
    label: 'Push to talk and mute',
    hint: 'Like push to talk, but releasing the key mutes the microphone completely — no room tone leaks out between phrases.',
  },
]

function VoiceSection({
  settings,
  set,
  vad,
  micMode,
}: CommonProps & { vad: VadState; micMode: MicMode }) {
  const mode = MIC_MODES.find((m) => m.value === micMode) ?? MIC_MODES[0]!

  return (
    <Section
      id="voice"
      title="Voice"
      desc="When the microphone opens decides how you sound to everyone else. Opus is never re-encoded, so this is capture, gating and playback."
    >
      <Row wide label="Mic activation" hint={mode.hint}>
        <fieldset className="segmented">
          <legend className="sr-only">Mic activation mode</legend>
          {MIC_MODES.map((m) => (
            <label key={m.value}>
              <input
                type="radio"
                name="mic-mode"
                value={m.value}
                checked={micMode === m.value}
                onChange={() => set('micMode', m.value)}
              />
              <span>{m.label}</span>
            </label>
          ))}
        </fieldset>
      </Row>

      {/* The meter reads the real microphone via an AnalyserNode on the local
          track, and the marker is the threshold — the same value the row below
          edits, in keyboard-reachable form. */}
      <LevelMeter
        vad={vad}
        thresholdDb={settings.openThresholdDb}
        active={micMode === 'vad'}
        onThreshold={(db) => set('openThresholdDb', db)}
      />

      {micMode === 'vad' ? (
        <>
          <Row
            label="Open threshold"
            hint="Where the gate sits. Raise it to ignore a noisy room, lower it when people say they cannot hear you."
          >
            <Slider
              min={LEVEL_MIN_DB}
              max={LEVEL_MAX_DB}
              step={1}
              value={settings.openThresholdDb}
              format={(v) => `${v} dBFS`}
              label="Open threshold in dBFS"
              onChange={(v) => set('openThresholdDb', v)}
            />
          </Row>

          <Row
            label="Hold open"
            hint="How long the mic stays open after you stop talking, so short gaps between sentences do not cut you off."
          >
            <Slider
              min={0}
              max={1000}
              step={50}
              value={settings.holdOpenMs}
              format={(v) => `${v} ms`}
              label="Hold open in milliseconds"
              onChange={(v) => set('holdOpenMs', v)}
            />
          </Row>

          <Row
            label="Release after"
            hint="How much silence closes the gate again. Longer keeps you live through a pause while you think."
          >
            <Slider
              min={0}
              max={1500}
              step={50}
              value={settings.releaseAfterMs}
              format={(v) => `${v} ms`}
              label="Release after in milliseconds"
              onChange={(v) => set('releaseAfterMs', v)}
            />
          </Row>
        </>
      ) : (
        <Row
          label="Push to talk key"
          hint={`Hold to transmit. ${settings.pttKey} today; releasing the key closes the mic.`}
        >
          <select
            className="field-select"
            aria-label="Push to talk key"
            value={settings.pttKey}
            onChange={(e) => set('pttKey', e.currentTarget.value)}
          >
            {['Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'KeyF', 'KeyV'].map(
              (code) => (
                <option key={code} value={code}>
                  {keyLabel(code)}
                </option>
              ),
            )}
          </select>
        </Row>
      )}

      <DeviceRow
        label="Input device"
        hint="Requires microphone permission. Changing this reconnects your microphone."
        value={settings.inputDeviceId}
        onChange={(v) => set('inputDeviceId', v)}
        kind="audioinput"
      />

      <DeviceRow
        label="Output device"
        hint="Four simultaneous speaker slots share this output."
        value={settings.outputDeviceId}
        onChange={(v) => set('outputDeviceId', v)}
        kind="audiooutput"
      />

      <Row
        label="Automatic gain control"
        hint="The AGC button in the voice bar. Defaults to on."
      >
        <Switch
          checked={settings.autoGain}
          label="Automatic gain control"
          onChange={(v) => set('autoGain', v)}
        />
      </Row>
    </Section>
  )
}

function keyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  return code.replace('Left', ' (left)').replace('Right', ' (right)')
}

/* ───────────────────────────────────────────────────────────────── controls -- */

function LevelMeter({
  vad,
  thresholdDb,
  active,
  onThreshold,
}: {
  vad: VadState
  thresholdDb: number
  active: boolean
  onThreshold: (db: number) => void
}) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragging = useRef(false)

  const setFromClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current
      if (!track) return
      const box = track.getBoundingClientRect()
      const fraction = Math.min(1, Math.max(0, (clientX - box.left) / box.width))
      onThreshold(Math.round(fractionToDb(fraction)))
    },
    [onThreshold],
  )

  const levelPct = Math.max(0, Math.min(100, dbToFraction(vad.db) * 100))
  const thresholdPct = dbToFraction(thresholdDb) * 100
  const state =
    vad.clipping
      ? 'clipping — lower input gain'
      : active
        ? vad.open
          ? 'transmitting'
          : 'gate closed'
        : 'mic closed · hold to talk'

  return (
    <Row
      stacked
      label="Input level"
      hint="Drag the marker to move the threshold, or use the row below. The level is your live microphone."
    >
      <div className="level">
        <div className={`level-readout${vad.clipping ? ' is-clipping' : ''}`}>
          <span className="level-state">{state}</span>
          <span>
            peak{' '}
            <span className="level-value">
              {vad.db > 0 ? '+' : '−'}
              {Math.abs(Math.round(vad.db))}
            </span>{' '}
            dBFS
          </span>
        </div>
        <div
          className={`level-track${vad.open ? ' is-open' : ''}`}
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="Open threshold in dBFS"
          aria-valuemin={LEVEL_MIN_DB}
          aria-valuemax={LEVEL_MAX_DB}
          aria-valuenow={thresholdDb}
          aria-valuetext={`${thresholdDb} dBFS`}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            dragging.current = true
            setFromClientX(e.clientX)
          }}
          onPointerMove={(e) => {
            if (dragging.current) setFromClientX(e.clientX)
          }}
          onPointerUp={() => {
            dragging.current = false
          }}
          onPointerCancel={() => {
            dragging.current = false
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') onThreshold(Math.max(LEVEL_MIN_DB, thresholdDb - 1))
            else if (e.key === 'ArrowRight') onThreshold(Math.min(LEVEL_MAX_DB, thresholdDb + 1))
            else return
            e.preventDefault()
          }}
        >
          {/* Green is reserved for the speaking ring, so the level fill is grey
              and only brightens when the gate is actually open. */}
          <div className="level-fill" style={{ width: `${levelPct}%` }} />
          <div className="level-threshold" style={{ left: `${thresholdPct}%` }} />
        </div>
        <div className="level-scale">
          <span>−60</span>
          {/* The middle tick is the shipped threshold rather than an arbitrary
              number in the middle of the range: a scale that does not mark where
              the default sits sends people hunting for a setting they have not
              changed. Kept in step with DEFAULT_SETTINGS.openThresholdDb. */}
          <span>−45</span>
          <span>−6 dBFS</span>
        </div>
      </div>
    </Row>
  )
}

function Slider({
  min,
  max,
  step,
  value,
  format,
  label,
  onChange,
}: {
  min: number
  max: number
  step: number
  value: number
  format: (value: number) => string
  label: string
  onChange: (value: number) => void
}) {
  // The painted fill is the value. A hardcoded percentage in the gradient lies
  // about every slider that is not sitting at that percentage.
  const pct = ((value - min) / (max - min)) * 100
  return (
    <>
      <input
        className="slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        style={{ ['--fill' as string]: `${pct}%` }}
        onChange={(e) => onChange(Number(e.currentTarget.value))}
      />
      <span className="slider-value">{format(value)}</span>
    </>
  )
}

/**
 * Audio device picker.
 *
 * Labels are empty until a permission has been granted at least once, because
 * that is what the browser enforces. The join gesture already asks for the
 * microphone, so by the time this renders in a live session the labels are
 * there; the placeholder covers the pre-join case.
 */
function DeviceRow({
  label,
  hint,
  value,
  onChange,
  kind,
}: {
  label: string
  hint: string
  value: string
  onChange: (value: string) => void
  kind: MediaDeviceKind
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices()
        if (cancelled) return
        const matching = all.filter((d) => d.kind === kind)
        setDevices(matching)
        setError(null)
      } catch {
        if (!cancelled) setError('devices unavailable')
      }
    }
    void load()
    const onChangeDevices = () => void load()
    navigator.mediaDevices.addEventListener?.('devicechange', onChangeDevices)
    return () => {
      cancelled = true
      navigator.mediaDevices.removeEventListener?.('devicechange', onChangeDevices)
    }
  }, [kind])

  // A remembered device that is no longer present must not silently select
  // nothing: fall back to the default rather than showing a stale choice.
  const missing = value !== '' && devices.length > 0 && !devices.some((d) => d.deviceId === value)

  return (
    <Row label={label} hint={missing ? `${hint} The remembered device is no longer connected.` : hint}>
      <select
        className="field-select"
        aria-label={label}
        value={missing ? '' : value}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        <option value="">Default</option>
        {devices.map((d, i) => (
          <option key={d.deviceId || i} value={d.deviceId}>
            {d.label || `${kind === 'audioinput' ? 'Microphone' : 'Output'} ${i + 1}`}
          </option>
        ))}
      </select>
      {error ? <span className="row-error">{error}</span> : null}
    </Row>
  )
}

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
}) {
  return (
    <button
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
    />
  )
}

/* ───────────────────────────────────────────────────────── Text & appearance -- */

function TextSection({ settings, set }: CommonProps) {
  return (
    <Section id="text" title="Text & chat" desc="How messages behave.">
      <Row label="Send message on" hint="Enter is the current behaviour; Ctrl + Enter suits multi-line text.">
        <select
          className="field-select"
          aria-label="Send message on"
          value={settings.sendKey}
          onChange={(e) => set('sendKey', e.currentTarget.value as Settings['sendKey'])}
        >
          <option value="enter">Enter</option>
          <option value="ctrl-enter">Ctrl + Enter</option>
        </select>
      </Row>

      <Row
        label="Notification sound"
        hint="Plays when a message arrives in a channel you are not focused on."
      >
        <Switch
          checked={settings.notifySound}
          label="Notification sound"
          onChange={(v) => set('notifySound', v)}
        />
      </Row>

      <Row label="Highlight mentions" hint="Tints rows that mention your display name.">
        <Switch
          checked={settings.highlightMentions}
          label="Highlight mentions"
          onChange={(v) => set('highlightMentions', v)}
        />
      </Row>

      <Row
        label="Message grouping"
        hint="Tucks consecutive messages from one author within 5 minutes."
      >
        <Switch
          checked={settings.groupMessages}
          label="Message grouping"
          onChange={(v) => set('groupMessages', v)}
        />
      </Row>
    </Section>
  )
}

function AppearanceSection({ settings, set }: CommonProps) {
  const pct = 100 + settings.textScale * 10
  return (
    <Section
      id="appearance"
      title="Appearance"
      desc="Readability. The palette itself is fixed — green means speaking, and nothing else."
    >
      <Row label="Text size" hint={`Scales the whole interface. Now ${pct}%.`}>
        <Slider
          min={0}
          max={4}
          step={1}
          value={settings.textScale}
          format={() => `${pct}%`}
          label="Text size"
          onChange={(v) => set('textScale', v as Settings['textScale'])}
        />
      </Row>

      <Row
        label="Reduce motion"
        hint="Removes transitions. The speaking ring still appears — it just stops fading."
      >
        <Switch
          checked={settings.reduceMotion}
          label="Reduce motion"
          onChange={(v) => set('reduceMotion', v)}
        />
      </Row>

      <Row
        label="Always show member list"
        hint="Off moves it into the header as a drawer on narrow screens, which is the current behaviour. On keeps it in the grid down to a phone-width viewport."
      >
        <Switch
          checked={settings.alwaysShowMembers}
          label="Always show member list"
          onChange={(v) => set('alwaysShowMembers', v)}
        />
      </Row>
    </Section>
  )
}

/* ───────────────────────────────────────────────────────────────── Connection -- */

function ConnectionSection({
  transport,
  audioSlots,
  connected,
  rttMs,
  onOpenDiagnostics,
  onForgetServers,
  onReset,
}: Pick<Props, 'transport' | 'audioSlots' | 'connected' | 'rttMs' | 'onOpenDiagnostics' | 'onForgetServers' | 'onReset'>) {
  return (
    <Section
      id="connection"
      title="Connection"
      desc="Diagnostics, and the fields the gateway owns."
    >
      {/* Read-only and read from the session rather than stored: a stored copy
          could contradict what the gateway actually negotiated, and the
          mismatch that matters here is silent (slots going dead). */}
      <Row
        readOnly
        label="Transport"
        hint="Set by the gateway's -transport flag. WebTransport over QUIC is not implemented yet."
      >
        <span className="readonly-value">{transport}</span>
      </Row>

      <Row
        readOnly
        label="Audio slots"
        hint="Set by -slots. Must match the client's AUDIO_SLOTS constant or audio slots go silent."
      >
        <span className="readonly-value">{audioSlots}</span>
      </Row>

      <Row
        label="Connection diagnostics"
        hint={
          connected
            ? `RTT ${rttMs ?? '—'} ms to server. Packet counts and the active ICE pair are in the panel.`
            : 'Not connected. The panel still shows the last counters it received.'
        }
      >
        <button className="button-quiet" onClick={onOpenDiagnostics}>
          Open panel
        </button>
      </Row>

      <Row
        label="Forget saved servers"
        hint="Clears the server list cached by the join screen."
      >
        <button className="button-danger" onClick={onForgetServers}>
          Forget servers
        </button>
      </Row>

      <div className="card-actions">
        <button className="button-quiet" onClick={onReset}>
          Reset to defaults
        </button>
      </div>
    </Section>
  )
}

/* ───────────────────────────────────────────────────────────────── primitives -- */

function Section({
  id,
  title,
  desc,
  children,
}: {
  id: string
  title: string
  desc: string
  children: React.ReactNode
}) {
  return (
    <section className="card" id={`section-${id}`}>
      <div className="card-head">
        <h2 className="card-title">{title}</h2>
        <p className="card-desc">{desc}</p>
      </div>
      {children}
    </section>
  )
}

function Row({
  label,
  hint,
  children,
  readOnly,
  tag = 'gateway',
  stacked,
  wide,
}: {
  label: string
  hint: string
  children: React.ReactNode
  readOnly?: boolean
  /** Who owns a read-only value. */
  tag?: string
  stacked?: boolean
  wide?: boolean
}) {
  const classes = ['row']
  if (readOnly) classes.push('is-readonly')
  if (stacked) classes.push('is-stacked')
  if (wide) classes.push('is-wide')
  return (
    <div className={classes.join(' ')}>
      <div className="row-label">
        <p className="row-name">
          {label}
          {readOnly ? <span className="row-readonly-tag">{tag}</span> : null}
        </p>
        <p className="row-hint">{hint}</p>
      </div>
      <div className="row-control">{children}</div>
    </div>
  )
}
