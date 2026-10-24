// Settings: a full-surface page. The channel rail and the roster are gone
// and the left column is a table of contents for the sections; the voice bar
// stays, because connection state and mic controls are not channel context.
// Every row binds to something real (settings/schema.ts for the stored
// shape); read-only rows show what the session owns and are plain text, not
// disabled inputs.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { dbToFraction, fractionToDb, LEVEL_MAX_DB, LEVEL_MIN_DB } from '../audio/gate'
import { keyLabel } from '../input/hotkeys'
import { useApp } from '../state/app'
import { openDialog } from '../state/dialogs'
import { useIdentity, useLevel, useStats } from '../state/stats'
import { setUi, useUi } from '../state/ui'
import {
  forgetPasswords,
  INPUT_GAIN_RANGE,
  JITTER_MAX_RANGE,
  JITTER_MIN_RANGE,
  MAX_TOKEN_LENGTH,
  MAX_TOKENS_PER_SERVER,
  serverKey,
  tokensFor,
  withTokens,
  type MicMode,
  type NoiseSuppression,
  type Settings,
} from '../settings/store'
import { useSettings } from '../settings/useSettings'
import { pathLabel } from './UserTile'

type SetFn = <K extends keyof Settings>(key: K, value: Settings[K]) => void
interface CommonProps {
  settings: Settings
  set: SetFn
}

const SECTIONS = [
  { id: 'profile', label: 'Profile', rows: 3 },
  { id: 'voice', label: 'Voice', rows: 6 },
  { id: 'playback', label: 'Playback', rows: 4 },
  { id: 'shortcuts', label: 'Shortcuts', rows: 3 },
  { id: 'text', label: 'Text & chat', rows: 4 },
  { id: 'appearance', label: 'Appearance', rows: 3 },
  { id: 'identity', label: 'Identity', rows: 3 },
  { id: 'tokens', label: 'Access tokens', rows: 1 },
  { id: 'connection', label: 'Connection', rows: 4 },
  { id: 'diagnostics', label: 'Audio diagnostics', rows: 1 },
] as const

export function SettingsPage() {
  const { settings, set, reset } = useSettings()
  const section = useTocSection(SECTIONS.map((s) => s.id))
  const close = () => setUi({ view: 'conversation' })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal, .context-menu')) close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="settings-layout">
      <nav className="toc" aria-label="Settings sections">
        <div className="toc-header">Settings</div>
        <div className="toc-scroll">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`toc-item${section.active === s.id ? ' is-active' : ''}`}
              aria-current={section.active === s.id ? 'true' : undefined}
              onClick={() => section.goTo(s.id)}
            >
              <span className="toc-item-name">{s.label}</span>
              <span className="toc-count">{s.rows}</span>
            </button>
          ))}
        </div>
      </nav>

      <main className="main">
        <div className="main-header">
          <span className="name">Settings</span>
          <span className="spacer"></span>
          <span className="topic">Saved to this browser</span>
          <button className="control" type="button" onClick={close} aria-label="Back to conversation" title="Back to conversation">
            ✕
          </button>
        </div>

        <div className="settings-scroll" ref={section.scrollerRef}>
          <div className="settings">
            <div className="local-note">
              <span aria-hidden="true">ℹ️</span>
              <span>
                <strong>These settings live in this browser only.</strong> The server keeps your registration and comment,
                nothing else. Clearing site data resets everything below, and your identity with it.
              </span>
            </div>

            <ProfileSection settings={settings} set={set} />
            <VoiceSection settings={settings} set={set} />
            <PlaybackSection settings={settings} set={set} />
            <ShortcutsSection settings={settings} />
            <TextSection settings={settings} set={set} />
            <AppearanceSection settings={settings} set={set} />
            <IdentitySection />
            <TokensSection settings={settings} set={set} />
            <ConnectionSection onReset={reset} />
            <DiagnosticsSection />
          </div>
        </div>
      </main>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────── table of contents */

/**
 * Which section is in view, and jumping to one. Positions come from
 * getBoundingClientRect against the scroll container (offsetTop would be
 * measured against the body); scrollTo rather than scrollIntoView, which
 * would scroll the shell too.
 */
function useTocSection(ids: readonly string[]) {
  const [active, setActive] = useState<string>(ids[0] ?? '')
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const key = ids.join('|')

  useEffect(() => {
    const list = key.split('|')
    const scroller = scrollerRef.current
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
          const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
          if (top <= scroller.scrollTop + 96) current = id
        }
        setActive(atBottom ? (list[list.length - 1] ?? current) : current)
      })
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [key])

  const goTo = useCallback((id: string) => {
    const scroller = scrollerRef.current
    const target = document.getElementById(`section-${id}`)
    if (!scroller || !target) return
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    scroller.scrollTo({ top: Math.max(0, top - 24) })
    setActive(id)
  }, [])

  return { active, goTo, scrollerRef }
}

/* ────────────────────────────────────────────────────────────────── Profile -- */

function ProfileSection({ settings, set }: CommonProps) {
  return (
    <Section id="profile" title="Profile" desc="Who you are when you join, and where.">
      <Row label="Display name" hint="Shown in the channel tree and on every message you send.">
        <input
          className="field-input"
          type="text"
          value={settings.displayName}
          placeholder="guest"
          aria-label="Display name"
          maxLength={64}
          onChange={(e) => set('displayName', e.currentTarget.value.slice(0, 64))}
        />
      </Row>
      <Row label="Default server" hint={`host:port the join screen starts with. Empty means this page's own server (${location.host}).`}>
        <input
          className="field-input"
          type="text"
          value={settings.defaultAddress}
          placeholder={location.host}
          aria-label="Default server"
          spellCheck={false}
          onChange={(e) => set('defaultAddress', e.currentTarget.value.trim().slice(0, 255))}
        />
      </Row>
      <Row label="Remember server password" hint="Stores passwords in this browser so you are not asked each visit. Leave off on a shared machine.">
        <Switch checked={settings.rememberPassword} label="Remember server password" onChange={(v) => set('rememberPassword', v)} />
      </Row>
    </Section>
  )
}

/* ──────────────────────────────────────────────────────────────────── Voice -- */

const MIC_MODES: { value: MicMode; label: string; hint: string }[] = [
  {
    value: 'vad',
    label: 'Voice activity',
    hint: 'The mic opens when you start speaking and closes shortly after you stop.',
  },
  { value: 'ptt', label: 'Push to talk', hint: 'The mic stays closed until you hold the key. Nothing you say reaches the server otherwise.' },
  {
    value: 'ptt-mute',
    label: 'Push to talk and mute',
    hint: 'Like push to talk, but releasing the key mutes you completely: no room tone leaks out between phrases.',
  },
]

const NOISE_MODES: { value: NoiseSuppression; label: string; hint: string }[] = [
  { value: 'rnnoise', label: 'RNNoise', hint: 'A small neural network in this page removes fans, hum and keyboard noise before anything is sent.' },
  {
    value: 'deepfilter',
    label: 'DeepFilter',
    hint: 'DeepFilterNet, a larger network: removes more noise, typing and traffic included, with less damage to your voice. Downloads 10 MB once, uses about ten times the CPU of RNNoise and adds 10 ms more delay. A computer too slow for it gets RNNoise.',
  },
  { value: 'browser', label: 'Browser', hint: "The browser's own noise suppression. Lighter, and it varies from browser to browser." },
  { value: 'off', label: 'Off', hint: 'Nothing is removed. For a studio microphone, or to hear the room as it is.' },
]

const PTT_KEYS = ['Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'CapsLock', 'Backquote', 'KeyF', 'KeyV', 'KeyT', 'F1', 'F2', 'F3', 'F4']

/** A signed dB value with a real minus sign: +6 dB, −62 dB. */
function fmtDb(v: number, unit = 'dB'): string {
  const r = Math.round(v)
  return `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r)} ${unit}`
}

function VoiceSection({ settings, set }: CommonProps) {
  const micMode = settings.micMode
  const auto = settings.audioAuto
  const mode = MIC_MODES.find((m) => m.value === micMode) ?? MIC_MODES[0]!
  const noise = NOISE_MODES.find((m) => m.value === settings.noiseSuppression) ?? NOISE_MODES[0]!
  const keys = PTT_KEYS.includes(settings.pttKey) ? PTT_KEYS : [settings.pttKey, ...PTT_KEYS]
  return (
    <Section id="voice" title="Voice" desc="When the microphone opens and how it sounds to everyone else. Voice is Opus, 20 ms frames.">
      <Row wide label="Mic activation" hint={mode.hint}>
        <fieldset className="segmented">
          <legend className="sr-only">Mic activation mode</legend>
          {MIC_MODES.map((m) => (
            <label key={m.value}>
              <input type="radio" name="mic-mode" value={m.value} checked={micMode === m.value} onChange={() => set('micMode', m.value)} />
              <span>{m.label}</span>
            </label>
          ))}
        </fieldset>
      </Row>

      <DeviceRow
        label="Input device"
        hint="Requires microphone permission. Changing it reopens your microphone."
        value={settings.inputDeviceId}
        onChange={(v) => set('inputDeviceId', v)}
        kind="audioinput"
      />

      <Row label="Automatic audio" hint="Sets volume, noise removal and when your mic opens, and keeps adjusting while you talk.">
        <Switch checked={auto} label="Automatic audio" onChange={(v) => set('audioAuto', v)} />
      </Row>

      <LevelMeter auto={auto} vad={micMode === 'vad'} thresholdDb={settings.openThresholdDb} onThreshold={(db) => set('openThresholdDb', db)} />

      {micMode !== 'vad' ? (
        <Row label="Push to talk key" hint={`Hold ${keyLabel(settings.pttKey)} to transmit; releasing it closes the mic. Ignored while you type.`}>
          <select className="field-select" aria-label="Push to talk key" value={settings.pttKey} onChange={(e) => set('pttKey', e.currentTarget.value)}>
            {keys.map((code) => (
              <option key={code} value={code}>
                {keyLabel(code)}
              </option>
            ))}
          </select>
        </Row>
      ) : null}

      <Advanced notice={auto ? 'Automatic audio is on; these apply when it is off.' : null}>
        <Row label="Input gain" hint="Boosts or cuts your microphone before anything else. A limiter keeps a boosted voice from clipping.">
          <Slider
            min={INPUT_GAIN_RANGE[0]}
            max={INPUT_GAIN_RANGE[1]}
            step={1}
            value={settings.inputGainDb}
            format={(v) => fmtDb(v)}
            label="Input gain in dB"
            onChange={(v) => set('inputGainDb', v)}
          />
        </Row>
        <Row wide label="Noise suppression" hint={noise.hint}>
          <div className="segmented" role="radiogroup" aria-label="Noise suppression">
            {NOISE_MODES.map((m) => (
              <label key={m.value}>
                <input
                  type="radio"
                  name="noise-suppression"
                  value={m.value}
                  checked={settings.noiseSuppression === m.value}
                  onChange={() => set('noiseSuppression', m.value)}
                />
                <span>{m.label}</span>
              </label>
            ))}
          </div>
        </Row>
        <Row label="Echo cancellation" hint="Keeps what comes out of your speakers from going back out through your mic. Leave it on unless you wear headphones.">
          <Switch checked={settings.echoCancellation} label="Echo cancellation" onChange={(v) => set('echoCancellation', v)} />
        </Row>
        <Row label="Browser gain control" hint="The browser's own automatic gain. It raises silence and room noise too, so it is off in automatic audio.">
          <Switch checked={settings.autoGain} label="Browser gain control" onChange={(v) => set('autoGain', v)} />
        </Row>
        {micMode === 'vad' ? (
          <>
            <Row label="Open threshold" hint="Where the gate sits. Raise it to ignore a noisy room, lower it when people say they cannot hear you.">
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
            <Row label="Release after" hint="How long the gate stays open once you stop, so pauses between sentences do not cut you off.">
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
        ) : null}
      </Advanced>
    </Section>
  )
}

/* ──────────────────────────────────────────────────────────────── Playback -- */

function PlaybackSection({ settings, set }: CommonProps) {
  return (
    <Section id="playback" title="Playback" desc="Where voices come out, and how they are placed around you.">
      <DeviceRow
        label="Output device"
        hint="Every speaker plays through this output. Some browsers only offer the default."
        value={settings.outputDeviceId}
        onChange={(v) => set('outputDeviceId', v)}
        kind="audiooutput"
      />
      <Row label="Automatic playback" hint="Removes background noise from each person you hear and evens out their volumes, so nobody is too quiet or too loud.">
        <Switch checked={settings.outputAuto} label="Automatic playback" onChange={(v) => set('outputAuto', v)} />
      </Row>
      <PositionalRow settings={settings} set={set} />
      <Advanced notice={settings.outputAuto ? 'Automatic playback is on; these apply when it is off.' : null}>
        <Row label="Jitter buffer floor" hint="The least audio held per speaker. Lower is snappier; too low crackles on a busy network.">
          <Slider
            min={JITTER_MIN_RANGE[0]}
            max={JITTER_MIN_RANGE[1]}
            step={10}
            value={settings.jitterMinMs}
            format={(v) => `${v} ms`}
            label="Jitter buffer floor in milliseconds"
            onChange={(v) => {
              set('jitterMinMs', v)
              if (settings.jitterMaxMs < v + 20) set('jitterMaxMs', v + 20)
            }}
          />
        </Row>
        <Row label="Jitter buffer ceiling" hint="The most it may grow to on a bad connection before it drops audio to catch up.">
          <Slider
            min={JITTER_MAX_RANGE[0]}
            max={JITTER_MAX_RANGE[1]}
            step={20}
            value={settings.jitterMaxMs}
            format={(v) => `${v} ms`}
            label="Jitter buffer ceiling in milliseconds"
            onChange={(v) => set('jitterMaxMs', Math.max(v, settings.jitterMinMs + 20))}
          />
        </Row>
      </Advanced>
    </Section>
  )
}

/**
 * The collapsed tuning area at the bottom of a card. With a notice the
 * controls inside are disabled (a disabled fieldset disables every one of
 * them) and the notice says why.
 */
function Advanced({ notice, children }: { notice: string | null; children: ReactNode }) {
  return (
    <details className="settings-advanced join-advanced">
      <summary>Advanced</summary>
      {notice ? <p className="settings-advanced-notice">{notice}</p> : null}
      <fieldset className={`settings-advanced-body${notice ? ' is-readonly' : ''}`} disabled={notice !== null}>
        {children}
      </fieldset>
    </details>
  )
}

function PositionalRow({ settings, set }: CommonProps) {
  const suggested = useApp((s) => s.config?.suggestPositional ?? false)
  const mode = settings.positionalAudio
  const on = mode === 'auto' ? suggested : mode === 'on'
  const hint =
    'Places each voice around you by the position its app reports. Positions come from apps (a game, a map) using ' +
    "this page's window.mumbleNeo API; a browser cannot read them from games on its own. " +
    (mode === 'auto'
      ? `Following the server's suggestion (${suggested ? 'on' : 'off'}).`
      : `Set by you; the server suggests ${suggested ? 'on' : 'off'}.`)
  return (
    <Row label="Positional audio" hint={hint}>
      <div className="positional-control">
        {mode !== 'auto' ? (
          <button className="button-quiet" type="button" onClick={() => set('positionalAudio', 'auto')}>
            Follow server
          </button>
        ) : null}
        <Switch checked={on} label="Positional audio" onChange={(v) => set('positionalAudio', v ? 'on' : 'off')} />
      </div>
    </Row>
  )
}

/* ─────────────────────────────────────────────────────────────── Shortcuts -- */

function ShortcutsSection({ settings }: { settings: Settings }) {
  return (
    <Section id="shortcuts" title="Shortcuts" desc="Keys work anywhere in the app except while you type in a field.">
      <Row readOnly tag="fixed" label="Mute and deafen" hint="Toggle your microphone, or everything you hear.">
        <span className="readonly-value">M · D</span>
      </Row>
      <Row
        label="Whisper and shout"
        hint={
          settings.voiceTargets.length
            ? 'Hold a key to talk to these targets instead of your channel.'
            : 'Hold a key to talk to chosen people or channels instead of your own channel. None set up yet.'
        }
      >
        <button className="button-quiet" type="button" onClick={() => openDialog({ kind: 'voiceTargets' })}>
          Edit targets
        </button>
      </Row>
      {settings.voiceTargets.length ? (
        <div className="row is-stacked">
          <ul className="binding-list">
            {settings.voiceTargets.map((b) => (
              <li key={b.id}>
                <span className="kbd">{keyLabel(b.key)}</span>
                <span className="binding-label">{b.label}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Section>
  )
}

/* ─────────────────────────────────────────────────────── Text & appearance -- */

function TextSection({ settings, set }: CommonProps) {
  return (
    <Section id="text" title="Text & chat" desc="How messages behave.">
      <Row label="Send message on" hint="Enter is the usual; Ctrl + Enter suits longer text.">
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
      <Row label="Notification sound" hint="A short beep when a message arrives while this tab is in the background.">
        <Switch checked={settings.notifySound} label="Notification sound" onChange={(v) => set('notifySound', v)} />
      </Row>
      <Row label="Highlight mentions" hint="Tints messages that mention your display name.">
        <Switch checked={settings.highlightMentions} label="Highlight mentions" onChange={(v) => set('highlightMentions', v)} />
      </Row>
      <Row label="Message grouping" hint="Tucks consecutive messages from one author within 5 minutes.">
        <Switch checked={settings.groupMessages} label="Message grouping" onChange={(v) => set('groupMessages', v)} />
      </Row>
    </Section>
  )
}

function AppearanceSection({ settings, set }: CommonProps) {
  const pct = 100 + settings.textScale * 10
  return (
    <Section id="appearance" title="Appearance" desc="Readability. The palette is fixed: green means speaking, and nothing else.">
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
      <Row label="Reduce motion" hint="Removes transitions. The speaking ring still appears; it just stops fading.">
        <Switch checked={settings.reduceMotion} label="Reduce motion" onChange={(v) => set('reduceMotion', v)} />
      </Row>
      <Row label="Always show member list" hint="Keeps the member list in the layout down to tablet width instead of moving it into a drawer.">
        <Switch checked={settings.alwaysShowMembers} label="Always show member list" onChange={(v) => set('alwaysShowMembers', v)} />
      </Row>
    </Section>
  )
}

/* ──────────────────────────────────────────────────────────────── Identity -- */

function IdentitySection() {
  const identity = useIdentity()
  const connected = useApp((s) => s.status.phase === 'connected')
  return (
    <Section id="identity" title="Identity" desc="There are no accounts and no passwords to sign in with: this browser holds a key pair, and the key is you.">
      <Row
        readOnly
        tag="browser"
        label="Fingerprint"
        hint="SHA-256 of your public key. Registration, bans and admin rights attach to it. The private key never leaves this browser."
      >
        <span className="readonly-value is-wrapping">{identity?.fingerprint ?? '—'}</span>
      </Row>
      <Row readOnly tag="browser" label="Created" hint="When this browser made its key pair.">
        <span className="readonly-value">{identity?.created ? new Date(identity.created).toLocaleString() : '—'}</span>
      </Row>
      <div className="local-note is-warning" role="note">
        <span aria-hidden="true">⚠️</span>
        <span>
          <strong>Clearing this site&apos;s data deletes the key for good.</strong> A registered account then has to be linked
          again from another browser (or by an admin). Link a second browser before you rely on one.
        </span>
      </div>
      <Row label="Linked browsers" hint="Register, link another browser with a one-time code, or remove a lost one.">
        <button className="button-quiet" type="button" disabled={!connected} onClick={() => openDialog({ kind: 'identity' })}>
          Manage
        </button>
      </Row>
    </Section>
  )
}

/* ─────────────────────────────────────────────────────────── Access tokens -- */

function TokensSection({ settings, set }: CommonProps) {
  const address = useUi((s) => s.address)
  const server = serverKey(address)
  const tokens = tokensFor(settings, address)
  const others = Object.keys(settings.accessTokens).filter((k) => k !== server).length
  const [draft, setDraft] = useState('')
  const save = (list: string[]) => set('accessTokens', withTokens(settings.accessTokens, address, list))
  const value = draft.trim()
  const full = tokens.length >= MAX_TOKENS_PER_SERVER
  const add = () => {
    if (!value || full) return
    if (!tokens.includes(value)) save([...tokens, value])
    setDraft('')
  }
  return (
    <Section
      id="tokens"
      title="Access tokens"
      desc="Passwords for channels: an admin can let anyone holding a token into a channel (a #token group in its access control). Kept per server and sent every time you join it."
    >
      <Row
        label={`Tokens for ${server || 'this server'}`}
        hint={`Applied as soon as you change them.${others ? ` ${others} other server${others === 1 ? ' has' : 's have'} tokens saved too.` : ''}`}
        stacked
      >
        <div className="token-list">
          {tokens.length === 0 ? <span className="readonly-value">No tokens yet.</span> : null}
          {tokens.map((t) => (
            <div className="token-item" key={t}>
              <code>{t}</code>
              <button className="button-quiet" type="button" aria-label={`Remove token ${t}`} onClick={() => save(tokens.filter((x) => x !== t))}>
                Remove
              </button>
            </div>
          ))}
          <form
            className="token-add"
            onSubmit={(e) => {
              e.preventDefault()
              add()
            }}
          >
            <input
              className="field-input"
              type="text"
              value={draft}
              placeholder={full ? `At most ${MAX_TOKENS_PER_SERVER} tokens` : 'New token'}
              aria-label="New access token"
              spellCheck={false}
              autoComplete="off"
              maxLength={MAX_TOKEN_LENGTH}
              disabled={full}
              onChange={(e) => setDraft(e.currentTarget.value)}
            />
            <button className="button-quiet" type="submit" disabled={!value || full}>
              Add
            </button>
          </form>
        </div>
      </Row>
    </Section>
  )
}

/* ────────────────────────────────────────────────────────────── Connection -- */

function ConnectionSection({ onReset }: { onReset: () => void }) {
  const stats = useStats()
  const connected = useApp((s) => s.status.phase === 'connected')
  const [forgot, setForgot] = useState(false)
  return (
    <Section id="connection" title="Connection" desc="What the session negotiated. Read from the session, never stored.">
      <Row
        readOnly
        label="Transport"
        hint={
          stats?.transport === 'relay'
            ? 'UDP did not reach the server, so control, voice and blobs ride one WebSocket over HTTPS. Every reconnect tries QUIC first.'
            : 'Control, voice and blobs all ride one QUIC connection.'
        }
      >
        <span className="readonly-value">
          {pathLabel(stats?.transport ?? 'quic')}
          {stats?.fallbackStream ? ' (stream fallback)' : ''}
        </span>
      </Row>
      <Row readOnly label="Codec" hint="Encoded and decoded in the browser by WebCodecs; never re-encoded on the way.">
        <span className="readonly-value">opus 20 ms</span>
      </Row>
      <Row
        label="Connection diagnostics"
        hint={
          connected && stats
            ? `RTT ${stats.rttMs !== undefined ? Math.round(stats.rttMs) : '—'} ms to the server, voice ${stats.voiceRttMs !== undefined ? Math.round(stats.voiceRttMs) : '—'} ms.`
            : 'Not connected. The panel shows the last counters it received.'
        }
      >
        <button className="button-quiet" type="button" onClick={() => setUi({ view: 'conversation', diagnosticsOpen: true })}>
          Open panel
        </button>
      </Row>
      <Row label="Forget saved passwords" hint="Removes every server password this browser remembered.">
        <button
          className="button-danger"
          type="button"
          onClick={() => {
            forgetPasswords()
            setForgot(true)
          }}
        >
          {forgot ? 'Forgotten' : 'Forget passwords'}
        </button>
      </Row>
      <div className="card-actions">
        <button className="button-quiet" type="button" onClick={onReset}>
          Reset to defaults
        </button>
      </div>
    </Section>
  )
}

/* ──────────────────────────────────────────────────────────── Diagnostics -- */

function DiagnosticsSection() {
  const stats = useStats()
  const users = useApp((s) => s.users)
  const speakers = Object.entries(stats?.speakers ?? {})
  return (
    <Section id="diagnostics" title="Audio diagnostics" desc="The jitter buffer of everyone you are hearing, from the engine, about once a second.">
      {speakers.length === 0 ? (
        <div className="row is-stacked">
          <p className="row-hint">Nobody is being played right now. Rows appear while someone talks.</p>
        </div>
      ) : (
        <div className="row is-stacked">
          <div className="table-scroll">
            <table className="diag-table">
              <thead>
                <tr>
                  <th scope="col">Speaker</th>
                  <th scope="col">Buffered</th>
                  <th scope="col">Target</th>
                  <th scope="col">Decoded</th>
                  <th scope="col">Lost</th>
                  <th scope="col">Late</th>
                  <th scope="col">Concealed</th>
                  <th scope="col">Underruns</th>
                </tr>
              </thead>
              <tbody>
                {speakers.map(([session, sp]) => (
                  <tr key={session} className={sp.underruns > 0 || sp.bufferedMs > sp.targetMs * 2 ? 'is-warn' : undefined}>
                    <th scope="row">{users.get(Number(session))?.name ?? `#${session}`}</th>
                    <td>{Math.round(sp.bufferedMs)} ms</td>
                    <td>{Math.round(sp.targetMs)} ms</td>
                    <td>{sp.framesDecoded}</td>
                    <td>{sp.lost}</td>
                    <td>{sp.late}</td>
                    <td>{Math.round(sp.concealedMs)} ms</td>
                    <td>{sp.underruns}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Section>
  )
}

/* ───────────────────────────────────────────────────────────────── controls -- */

/**
 * The live input level. Manually, the marker is the open threshold and you
 * drag it. With automatic audio, the marker is where the engine has put the
 * threshold, it moves on its own, and the readout says what gain and noise
 * floor it is working with.
 */
function LevelMeter({ auto, vad, thresholdDb, onThreshold }: { auto: boolean; vad: boolean; thresholdDb: number; onThreshold: (db: number) => void }) {
  const level = useLevel()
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

  // In automatic audio the engine's threshold, once it has reported one.
  const shownDb = auto ? (level.thresholdDb ?? thresholdDb) : thresholdDb
  const levelPct = Math.max(0, Math.min(100, dbToFraction(level.db) * 100))
  const thresholdPct = Math.max(0, Math.min(100, dbToFraction(shownDb) * 100))
  const state = level.clip
    ? auto
      ? 'clipping — turning down'
      : 'clipping — lower input gain'
    : level.open
      ? 'transmitting'
      : !vad
        ? 'mic closed · hold to talk'
        : auto
          ? 'listening for your voice'
          : 'gate closed'
  const hint = auto
    ? vad
      ? 'The marker is where your mic opens. Automatic audio moves it as your voice and the room change.'
      : 'Your live microphone, after noise removal and gain.'
    : 'Drag the marker to move the threshold (the same value as the slider under Advanced). The level is your live microphone.'

  const draggable = !auto
  const trackProps = draggable
    ? {
        role: 'slider',
        tabIndex: 0,
        'aria-label': 'Open threshold in dBFS',
        'aria-valuemin': LEVEL_MIN_DB,
        'aria-valuemax': LEVEL_MAX_DB,
        'aria-valuenow': thresholdDb,
        'aria-valuetext': `${thresholdDb} dBFS`,
        onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          dragging.current = true
          setFromClientX(e.clientX)
        },
        onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => {
          if (dragging.current) setFromClientX(e.clientX)
        },
        onPointerUp: () => {
          dragging.current = false
        },
        onPointerCancel: () => {
          dragging.current = false
        },
        onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
          if (e.key === 'ArrowLeft') onThreshold(Math.max(LEVEL_MIN_DB, thresholdDb - 1))
          else if (e.key === 'ArrowRight') onThreshold(Math.min(LEVEL_MAX_DB, thresholdDb + 1))
          else return
          e.preventDefault()
        },
      }
    : { role: 'meter', 'aria-label': 'Input level', 'aria-valuemin': LEVEL_MIN_DB, 'aria-valuemax': LEVEL_MAX_DB, 'aria-valuenow': Math.round(level.db) }

  return (
    <Row stacked label="Input level" hint={hint}>
      <div className="level">
        <div className={`level-readout${level.clip ? ' is-clipping' : ''}`}>
          <span className="level-state">{state}</span>
          <span>
            peak{' '}
            <span className="level-value">
              {level.db > 0 ? '+' : '−'}
              {Math.abs(Math.round(level.db))}
            </span>{' '}
            dBFS
          </span>
        </div>
        <div className={`level-track${level.open ? ' is-open' : ''}${draggable ? '' : ' is-auto'}`} ref={trackRef} {...trackProps}>
          {/* Green is reserved for the speaking ring: the fill is grey and only brightens while the gate is open. */}
          <div className="level-fill" style={{ width: `${levelPct}%` }} />
          {vad || !auto ? <div className="level-threshold" style={{ left: `${thresholdPct}%` }} /> : null}
        </div>
        <div className="level-scale">
          <span>−60</span>
          {auto ? (
            <span className="level-auto">
              Gain <span className="level-value">{fmtDb(level.gainDb ?? 0)}</span>
              {level.noiseDb !== undefined ? (
                <>
                  {' '}
                  · Noise <span className="level-value">{fmtDb(level.noiseDb)}</span>
                </>
              ) : null}
            </span>
          ) : (
            <span>−45</span>
          )}
          <span>−6 dBFS</span>
        </div>
      </div>
    </Row>
  )
}

function Slider(props: { min: number; max: number; step: number; value: number; format: (v: number) => string; label: string; onChange: (v: number) => void }) {
  const { min, max, step, value, format, label, onChange } = props
  // The painted fill is the value, never a constant.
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
 * Audio device picker. Labels are empty until a permission has been granted
 * once, which the browser enforces; a remembered device that is gone falls
 * back to the default instead of silently selecting nothing.
 */
function DeviceRow({ label, hint, value, onChange, kind }: { label: string; hint: string; value: string; onChange: (v: string) => void; kind: MediaDeviceKind }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        if (!navigator.mediaDevices?.enumerateDevices) throw new Error('unavailable')
        const all = await navigator.mediaDevices.enumerateDevices()
        if (cancelled) return
        setDevices(all.filter((d) => d.kind === kind && d.deviceId !== 'default' && d.deviceId !== ''))
        setError(null)
      } catch {
        if (!cancelled) setError('devices unavailable')
      }
    }
    void load()
    const onChangeDevices = () => void load()
    navigator.mediaDevices?.addEventListener?.('devicechange', onChangeDevices)
    return () => {
      cancelled = true
      navigator.mediaDevices?.removeEventListener?.('devicechange', onChangeDevices)
    }
  }, [kind])

  const missing = value !== '' && devices.length > 0 && !devices.some((d) => d.deviceId === value)
  return (
    <Row label={label} hint={missing ? `${hint} The remembered device is no longer connected.` : hint}>
      <select className="field-select" aria-label={label} value={missing ? '' : value} onChange={(e) => onChange(e.currentTarget.value)}>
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

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button className="switch" type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />
}

/* ───────────────────────────────────────────────────────────────── primitives -- */

function Section({ id, title, desc, children }: { id: string; title: string; desc: string; children: ReactNode }) {
  return (
    <section className="card" id={`section-${id}`} aria-labelledby={`section-${id}-title`}>
      <div className="card-head">
        <h2 className="card-title" id={`section-${id}-title`}>
          {title}
        </h2>
        <p className="card-desc">{desc}</p>
      </div>
      {children}
    </section>
  )
}

function Row(props: { label: string; hint: string; children: ReactNode; readOnly?: boolean; tag?: string; stacked?: boolean; wide?: boolean }) {
  const { label, hint, children, readOnly, tag = 'session', stacked, wide } = props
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
