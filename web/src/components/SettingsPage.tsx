// Settings: a light Vista control panel in its own glass window. The task
// pane on the left lists the sections (one page each, like Control Panel);
// below 700px of window it folds into a "Section" dropdown above the page.
// Every control binds to something real (settings/schema.ts for the stored
// shape); read-only values show what the session owns and are plain text,
// not disabled inputs.
//
// Voice and Playback follow auto-enhance (settings/autoEnhance.ts): device
// pickers, mic mode, push-to-talk key and positional audio always apply and
// always show (in the desktop app, so does the global push-to-talk key); the controls a side's auto-enhance overrides
// (INPUT_MANUAL_KEYS, OUTPUT_MANUAL_KEYS) show only while that side is off.
//
// An admin (Write on the root channel, state/role.ts) also gets the
// Administration group: Overview, Channels, Groups & permissions, Registered
// users, Bans and Server settings (admin/). It appears once the root
// permissions are known, and an admin section open when the rights go falls
// back to Profile.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { deviceChoices } from '../audio/devices'
import type { CameraQualitySetting } from '../settings/schema'
import { CAMERA_QUALITY_INFO, CAMERA_QUALITY_ORDER } from './cameraLabels'
import { dbToFraction, LEVEL_MAX_DB, LEVEL_MIN_DB } from '../audio/gate'
import { acceleratorFromKey, acceleratorLabel } from '../desktop/accelerator'
import { desktopBridge, hasGlobalPushToTalk, type NeoDesktop } from '../desktop/bridge'
import { globalPttHint, globalPttStore } from '../desktop/controller'
import { keyLabel } from '../input/hotkeys'
import { formatFingerprint } from '../net/identity'
import { AUTO_ENHANCE_KEY, autoEnhanceOf } from '../settings/autoEnhance'
import { MIC_MODES } from '../settings/micModes'
import {
  forgetPasswords,
  INPUT_GAIN_RANGE,
  JITTER_MAX_RANGE,
  OUTPUT_VOLUME_RANGE,
  JITTER_MIN_RANGE,
  MAX_TOKEN_LENGTH,
  MAX_TOKENS_PER_SERVER,
  serverKey,
  tokensFor,
  withTokens,
  type NoiseSuppression,
  type Settings,
  type ThemeChoice,
} from '../settings/store'
import { useSettings } from '../settings/useSettings'
import { ROOT_CHANNEL, type ChannelId } from '../contracts/domain'
import { selfUser, useApp } from '../state/app'
import { openDialog } from '../state/dialogs'
import { isAdmin } from '../state/role'
import { useIdentity, useLevel, useStats } from '../state/stats'
import { useStore } from '../state/store'
import { setUi, useUi } from '../state/ui'
import { GlassWindow, Select, type SelectOption } from '../vista'
import { AdminBans } from './admin/AdminBans'
import { AdminChannels } from './admin/AdminChannels'
import { AdminGroups } from './admin/AdminGroups'
import { AdminOverview, serverAddress } from './admin/AdminOverview'
import { AdminServerSettings, ServerSettingsActions, useServerConfigDraft } from './admin/AdminServerSettings'
import { AdminUsers } from './admin/AdminUsers'
import { ADMIN_SECTIONS, fillServer, isAdminSection, shownSection } from './admin/sections'
import { Avatar } from './Avatar'
import { usePermissions } from './dialogs/serverState'
import { Check, Group, Row } from './settingsLayout'
import { BackArrow, CrumbArrow, GearIcon, InfoIcon, SECTION_ICONS, WarningIcon, type SettingsSectionId } from './settingsIcons'
import './settings.css'

type SetFn = <K extends keyof Settings>(key: K, value: Settings[K]) => void
interface CommonProps {
  settings: Settings
  set: SetFn
}

interface SectionInfo {
  id: SettingsSectionId
  label: string
  /** The page's main instruction and the line under it. */
  instruction: string
  sub: string
}

const SECTIONS: readonly SectionInfo[] = [
  { id: 'profile', label: 'Profile', instruction: 'Choose who you are when you join', sub: 'Your name, your picture, and the server the sign-in screen starts with.' },
  { id: 'voice', label: 'Voice', instruction: 'Choose how your voice is sent', sub: 'Changes apply right away and are saved to this browser.' },
  { id: 'playback', label: 'Playback', instruction: 'Choose how you hear everyone else', sub: 'Where voices come out, how they are cleaned up, and where they are placed around you.' },
  { id: 'video', label: 'Video', instruction: 'Choose how cameras are sent and shown', sub: 'Your camera, its quality, and the cameras of the people in your channel.' },
  { id: 'shortcuts', label: 'Shortcuts', instruction: 'Keys that work anywhere in the app', sub: 'Except while you type in a field.' },
  { id: 'text', label: 'Text & chat', instruction: 'Choose how messages behave', sub: 'Sending, sounds and how the chat is laid out.' },
  {
    id: 'appearance',
    label: 'Appearance',
    instruction: 'Choose how the interface looks',
    sub: 'Light or dark, and how large. In either theme green means speaking, and nothing else.',
  },
  {
    id: 'identity',
    label: 'Identity',
    instruction: 'Your identity is a key pair in this browser',
    sub: 'There are no accounts and no passwords to sign in with: this browser holds a key pair, and the key is you.',
  },
  {
    id: 'tokens',
    label: 'Access tokens',
    instruction: 'Tokens that let you into channels',
    sub: 'An admin can let anyone holding a token into a channel (a #token group in its access control). Kept per server and sent every time you join it.',
  },
  { id: 'connection', label: 'Connection', instruction: 'What this session negotiated', sub: 'Read from the session, never stored.' },
  {
    id: 'diagnostics',
    label: 'Audio diagnostics',
    instruction: 'The jitter buffer of everyone you hear',
    sub: 'From the engine, about once a second.',
  },
]

const SECTION_OPTIONS: SelectOption<SettingsSectionId>[] = SECTIONS.map((s) => ({ value: s.id, label: s.label }))
const ADMIN_OPTIONS: SelectOption<SettingsSectionId>[] = ADMIN_SECTIONS.map((s) => ({ value: s.id, label: s.label, hint: 'Administration' }))

// The page shown when settings opens again: the last one, or one asked for.
let lastSection: SettingsSectionId = 'profile'
// The channel Groups & permissions shows (Channels' "Access control…" picks it).
let lastAclChannel: ChannelId = ROOT_CHANNEL

/** Open the settings view, optionally on one section (e.g. 'voice' from an audio menu). */
export function openSettings(section?: SettingsSectionId): void {
  if (section) lastSection = section
  setUi({ view: 'settings' })
}

/** True while the viewport matches a media query. */
function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const mq = matchMedia(query)
    const update = () => setOn(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [query])
  return on
}

export function SettingsPage() {
  const { settings, set, reset } = useSettings()
  const [section, setSection] = useState<SettingsSectionId>(lastSection)
  const [aclChannel, setAclChannel] = useState<ChannelId>(lastAclChannel)
  const touch = useMedia('(max-width: 639px)')
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const close = () => setUi({ view: 'conversation' })
  // Asks for the root permissions once; the Administration group waits for them.
  usePermissions(ROOT_CHANNEL)
  const admin = useApp(isAdmin)
  const address = useUi((u) => u.address)
  const server = useApp((s) => s.config?.serverName) || serverAddress(address)
  const serverDraft = useServerConfigDraft()
  const shown = shownSection(section, admin, 'profile')
  const adminInfo = isAdminSection(shown) ? ADMIN_SECTIONS.find((s) => s.id === shown) : undefined
  const info = adminInfo ?? SECTIONS.find((s) => s.id === shown) ?? SECTIONS[0]!

  const goTo = (id: SettingsSectionId) => {
    lastSection = id
    setSection(id)
    scrollRef.current?.scrollTo({ top: 0 })
  }
  const pickAclChannel = (id: ChannelId) => {
    lastAclChannel = id
    setAclChannel(id)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('.modal, .context-menu, [aria-modal="true"]')) close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const common = { settings, set }
  let page: ReactNode
  switch (shown) {
    case 'profile':
      page = <ProfileSection {...common} />
      break
    case 'voice':
      page = <VoiceSection {...common} touch={touch} />
      break
    case 'playback':
      page = <PlaybackSection {...common} touch={touch} />
      break
    case 'video':
      page = <VideoSection {...common} touch={touch} />
      break
    case 'shortcuts':
      page = <ShortcutsSection settings={settings} />
      break
    case 'text':
      page = <TextSection {...common} touch={touch} />
      break
    case 'appearance':
      page = <AppearanceSection {...common} touch={touch} />
      break
    case 'identity':
      page = <IdentitySection />
      break
    case 'tokens':
      page = <TokensSection {...common} />
      break
    case 'connection':
      page = <ConnectionSection onReset={reset} />
      break
    case 'diagnostics':
      page = <DiagnosticsSection />
      break
    case 'admin-overview':
      page = <AdminOverview />
      break
    case 'admin-channels':
      page = (
        <AdminChannels
          onAccess={(id) => {
            pickAclChannel(id)
            goTo('admin-groups')
          }}
        />
      )
      break
    case 'admin-groups':
      page = <AdminGroups channel={aclChannel} onChannel={pickAclChannel} touch={touch} />
      break
    case 'admin-users':
      page = <AdminUsers />
      break
    case 'admin-bans':
      page = <AdminBans touch={touch} />
      break
    case 'admin-server':
      page = <AdminServerSettings d={serverDraft} touch={touch} />
      break
  }

  return (
    <GlassWindow
      fill
      title="Mumble Neo — Settings"
      className="set-window"
      clientClassName={`set-client${touch ? ' v-touch' : ''}`}
      onClose={close}
      captionLabels={{ close: 'Close settings' }}
      captionsDisabled={['min', 'max']}
      toolbar={
        <>
          <button type="button" className="set-back" onClick={close} aria-label="Back to conversation" title="Back to conversation">
            <BackArrow />
          </button>
          <nav className="v-address set-crumbs" aria-label="Location">
            {adminInfo ? <span className="set-crumbs__admin">{SECTION_ICONS['admin-server']}</span> : <GearIcon />}
            <span className="set-crumbs__part">Settings</span>
            <CrumbArrow />
            {adminInfo ? (
              <>
                <span className="set-crumbs__part">Administration</span>
                <CrumbArrow />
              </>
            ) : null}
            <span className="set-crumbs__part" aria-current="page">
              {info.label}
            </span>
          </nav>
        </>
      }
    >
      <div className="set-layout">
        <nav className="set-pane" aria-label="Settings sections">
          <div className="set-pane__head">Settings</div>
          <ul className="set-pane__list">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="set-nav"
                  aria-current={shown === s.id ? 'page' : undefined}
                  onClick={() => goTo(s.id)}
                >
                  {SECTION_ICONS[s.id]}
                  {s.label}
                </button>
              </li>
            ))}
          </ul>
          {admin ? (
            <>
              <div className="set-pane__head set-pane__head--group" id="set-admin-head">
                Administration
              </div>
              <ul className="set-pane__list" aria-labelledby="set-admin-head">
                {ADMIN_SECTIONS.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="set-nav" aria-current={shown === s.id ? 'page' : undefined} onClick={() => goTo(s.id)}>
                      {SECTION_ICONS[s.id]}
                      {s.label}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <div className="set-pane__also">
            <div className="set-pane__head">See also</div>
            <button type="button" className="set-link" onClick={close}>
              Back to conversation
            </button>
          </div>
        </nav>

        <main className="set-main">
          <div className="set-sectionbar">
            <label id="set-section-l" htmlFor="set-section">
              Section:
            </label>
            <Select
              id="set-section"
              labelledBy="set-section-l"
              value={shown}
              options={admin ? [...SECTION_OPTIONS, ...ADMIN_OPTIONS] : SECTION_OPTIONS}
              onChange={goTo}
              touch={touch}
              className="set-sectionbar__select"
            />
          </div>
          <div className="set-scroll" ref={scrollRef}>
            <section className="set-page" id={`section-${info.id}`} aria-labelledby={`section-${info.id}-title`}>
              <h1 className="v-instruction set-page__title" id={`section-${info.id}-title`}>
                {fillServer(info.instruction, server)}
              </h1>
              <p className="set-page__sub">{fillServer(info.sub, server)}</p>
              <div className={`set-groups${adminInfo ? ' adm-wide' : ''}`}>{page}</div>
            </section>
          </div>
          <footer className="set-footer">
            <InfoIcon />
            {adminInfo ? (
              <span className="set-footer__text">{adminInfo.id === 'admin-server' && serverDraft.dirty ? 'You have changes that are not applied yet.' : adminInfo.foot}</span>
            ) : (
              <span className="set-footer__text">
                These settings live in this browser only.
                <span className="set-footer__more"> The server keeps your registration and comment; clearing site data resets everything here, your identity with it.</span>
              </span>
            )}
            {shown === 'admin-server' ? <ServerSettingsActions d={serverDraft} touch={touch} /> : null}
            <button type="button" className={`v-btn v-btn--default${touch ? ' v-btn--touch' : ''}`} onClick={close}>
              {adminInfo ? 'Close' : 'Done'}
            </button>
          </footer>
        </main>
      </div>
    </GlassWindow>
  )
}

/* ────────────────────────────────────────────────────────────────── Profile -- */

function ProfileSection({ settings, set }: CommonProps) {
  return (
    <Group title="Profile">
      <Row label="Display name" id="set-name" hint="Shown in the channel tree and on every message you send.">
        <input
          id="set-name"
          className="v-field set-wide"
          type="text"
          value={settings.displayName}
          placeholder="guest"
          maxLength={64}
          onChange={(e) => set('displayName', e.currentTarget.value.slice(0, 64))}
        />
      </Row>
      <ProfilePicture />
      <Row label="Default server" id="set-server" hint={`host:port the sign-in screen starts with. Empty means this page's own server (${location.host}).`}>
        <input
          id="set-server"
          className="v-field set-wide"
          type="text"
          value={settings.defaultAddress}
          placeholder={location.host}
          spellCheck={false}
          onChange={(e) => set('defaultAddress', e.currentTarget.value.trim().slice(0, 255))}
        />
      </Row>
      <Check
        label="Remember server password"
        hint="Stores passwords in this browser so you are not asked each visit. Leave off on a shared machine."
        checked={settings.rememberPassword}
        onChange={(v) => set('rememberPassword', v)}
      />
    </Group>
  )
}

/**
 * Your picture as the server you are on shows it, and the existing uploader
 * (crop, size limit, remove). Pictures live on the server, so this needs a
 * connection; registered users keep theirs across visits.
 */
function ProfilePicture() {
  const self = useApp(selfUser)
  const registered = self?.userId !== undefined
  const hint = !self
    ? 'Connect to a server to set your picture there; each server keeps its own.'
    : registered
      ? 'Everyone on this server sees it next to your name. It stays with your registered account.'
      : 'Everyone on this server sees it next to your name. Unregistered, it lasts until you leave.'
  return (
    <Row label="Picture" id="set-avatar" hint={hint}>
      <div className="set-avatar">
        {self ? <Avatar name={self.name} session={self.session} avatarHash={self.avatarHash} speaking={false} size="large" /> : null}
        <button
          id="set-avatar"
          className="v-btn"
          type="button"
          disabled={!self}
          aria-describedby="set-avatar-h"
          onClick={() => openDialog({ kind: 'avatar' })}
        >
          {self?.avatarHash ? 'Change picture…' : 'Choose picture…'}
        </button>
      </div>
    </Row>
  )
}

/* ──────────────────────────────────────────────────────────────────── Voice -- */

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

/**
 * Settings > Voice, desktop app only (not Android): the global push-to-talk key, recorded
 * from the next key pressed with its modifiers (a modifier alone waits for
 * the key), as an Electron accelerator. Escape cancels, Backspace clears.
 * The keydown is stopped here, so the in-page push-to-talk key does not
 * fire while it is being recorded.
 */
function GlobalPttRow({ desktop, value, onChange }: { desktop: NeoDesktop; value: string; onChange: (v: string) => void }) {
  const [capturing, setCapturing] = useState(false)
  const state = useStore(globalPttStore, (s) => s)
  const hint = capturing
    ? { text: 'Press the key, with Ctrl, Alt, Shift or the OS key if you like. Escape cancels, Backspace clears.', warn: false }
    : globalPttHint(state, value, desktop.platform)
  return (
    <Row label="Global push-to-talk key" id="set-gptt" hint={hint.text} hintClass={hint.warn ? 'is-warn' : undefined}>
      <button
        id="set-gptt"
        type="button"
        className={`v-btn key-capture${capturing ? ' is-capturing' : ''}`}
        aria-describedby="set-gptt-h"
        data-global-ptt={value}
        onClick={() => setCapturing(!capturing)}
        onBlur={() => setCapturing(false)}
        onKeyDown={(e) => {
          if (!capturing) return
          if (e.key === 'Tab') return setCapturing(false)
          e.preventDefault()
          e.stopPropagation()
          if (e.key === 'Escape') return setCapturing(false)
          if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
            onChange('')
            return setCapturing(false)
          }
          const acc = acceleratorFromKey(e, desktop.platform)
          if (!acc) return
          onChange(acc)
          setCapturing(false)
        }}
        onKeyUp={(e) => {
          if (capturing) e.stopPropagation()
        }}
      >
        {capturing ? 'Press a key…' : value ? acceleratorLabel(value, desktop.platform) : 'None'}
      </button>
      {value && !capturing ? (
        <button type="button" className="v-btn" onClick={() => onChange('')}>
          Clear
        </button>
      ) : null}
    </Row>
  )
}

function VoiceSection({ settings, set, touch }: CommonProps & { touch: boolean }) {
  const micMode = settings.micMode
  const vad = micMode === 'vad'
  const auto = autoEnhanceOf(settings).input
  const noise = NOISE_MODES.find((m) => m.value === settings.noiseSuppression) ?? NOISE_MODES[0]!
  const keys = PTT_KEYS.includes(settings.pttKey) ? PTT_KEYS : [settings.pttKey, ...PTT_KEYS]
  const desktop = desktopBridge()
  return (
    <>
      <Group title="Mic activation">
        <div className="set-radios" role="radiogroup" aria-label="Mic activation mode">
          {MIC_MODES.map((m) => (
            <label key={m.value} className="v-check v-check--top set-check">
              <input type="radio" name="mic-mode" value={m.value} checked={micMode === m.value} onChange={() => set('micMode', m.value)} />
              <span>
                <span className="set-check__label">{m.label}</span>
                <span className="set-check__hint">{m.hint}</span>
              </span>
            </label>
          ))}
        </div>
        {!vad ? (
          <Row label="Push to talk key" id="set-ptt" hint={`Hold ${keyLabel(settings.pttKey)} to transmit; releasing it closes the mic. Ignored while you type.`}>
            <Select
              id="set-ptt"
              labelledBy="set-ptt-l"
              aria-describedby="set-ptt-h"
              className="set-select set-select--short"
              touch={touch}
              value={settings.pttKey}
              options={keys.map((code) => ({ value: code, label: keyLabel(code) }))}
              onChange={(v) => set('pttKey', v)}
            />
          </Row>
        ) : null}
        {!vad && desktop && hasGlobalPushToTalk(desktop) ? <GlobalPttRow desktop={desktop} value={settings.globalPttKey} onChange={(v) => set('globalPttKey', v)} /> : null}
      </Group>

      <Group title="Input">
        <DeviceRow
          label="Input device"
          id="set-indev"
          hint="Requires microphone permission. Changing it reopens your microphone."
          value={settings.inputDeviceId}
          onChange={(v) => set('inputDeviceId', v)}
          kind="audioinput"
          touch={touch}
        />
        <LevelMeter auto={auto} vad={vad} thresholdDb={settings.openThresholdDb} />
        <Check
          label="Auto-enhance input"
          hint="Mumble Neo sets gain, noise suppression, echo cancellation and when your mic opens, and keeps adjusting while you talk."
          checked={auto}
          onChange={(v) => set(AUTO_ENHANCE_KEY.input, v)}
        />
        {!auto ? (
          <Advanced title="Advanced input settings">
            <Row label="Input gain" id="set-gain" value={fmtDb(settings.inputGainDb)} hint="Boosts or cuts your microphone before anything else. A limiter keeps a boosted voice from clipping.">
              <Range
                id="set-gain"
                min={INPUT_GAIN_RANGE[0]}
                max={INPUT_GAIN_RANGE[1]}
                step={1}
                ticks={7}
                value={settings.inputGainDb}
                text={fmtDb(settings.inputGainDb)}
                onChange={(v) => set('inputGainDb', v)}
              />
            </Row>
            {vad ? (
              <>
                <Row
                  label="Open threshold"
                  id="set-thr"
                  value={fmtDb(settings.openThresholdDb, 'dBFS')}
                  hint="Where the gate sits (the mark on the mic level). Raise it to ignore a noisy room, lower it when people say they cannot hear you."
                >
                  <Range
                    id="set-thr"
                    min={LEVEL_MIN_DB}
                    max={LEVEL_MAX_DB}
                    step={1}
                    ticks={10}
                    value={settings.openThresholdDb}
                    text={fmtDb(settings.openThresholdDb, 'dBFS')}
                    onChange={(v) => set('openThresholdDb', v)}
                  />
                </Row>
                <Row
                  label="Release after"
                  id="set-rel"
                  value={`${settings.releaseAfterMs} ms`}
                  hint="How long the gate stays open once you stop, so pauses between sentences do not cut you off."
                >
                  <Range
                    id="set-rel"
                    min={0}
                    max={1500}
                    step={50}
                    ticks={7}
                    value={settings.releaseAfterMs}
                    text={`${settings.releaseAfterMs} ms`}
                    onChange={(v) => set('releaseAfterMs', v)}
                  />
                </Row>
              </>
            ) : null}
            <Row label="Noise suppression" id="set-ns" hint={noise.hint}>
              <Select
                id="set-ns"
                labelledBy="set-ns-l"
                aria-describedby="set-ns-h"
                className="set-select set-select--short"
                touch={touch}
                value={settings.noiseSuppression}
                options={NOISE_MODES.map((m) => ({ value: m.value, label: m.label }))}
                onChange={(v) => set('noiseSuppression', v)}
              />
            </Row>
            <Check
              label="Echo cancellation"
              hint="Keeps what comes out of your speakers from going back out through your mic. Leave it on unless you wear headphones."
              checked={settings.echoCancellation}
              onChange={(v) => set('echoCancellation', v)}
            />
            <Check
              label="Browser gain control"
              hint="The browser's own automatic gain. It raises silence and room noise too, so auto-enhance keeps it off."
              checked={settings.autoGain}
              onChange={(v) => set('autoGain', v)}
            />
          </Advanced>
        ) : null}
      </Group>
    </>
  )
}

/** Playback > Output: the device, Auto-enhance output, and its advanced settings. */
function OutputGroup({ settings, set, touch }: CommonProps & { touch: boolean }) {
  const auto = autoEnhanceOf(settings).output
  return (
    <Group title="Output">
      <DeviceRow
        label="Output device"
        id="set-outdev"
        hint="Every speaker plays through this output. Some browsers only offer the default."
        value={settings.outputDeviceId}
        onChange={(v) => set('outputDeviceId', v)}
        kind="audiooutput"
        touch={touch}
      />
      <Check
        label="Auto-enhance output"
        hint="Mumble Neo removes background noise from each person you hear, evens out their volumes and buffers playback for you."
        checked={auto}
        onChange={(v) => set(AUTO_ENHANCE_KEY.output, v)}
      />
      {!auto ? (
        <Advanced title="Advanced output settings">
          <Row label="Output volume" id="set-outvol" value={`${settings.outputVolume}%`} hint="Everything you hear. The volume you set for a person applies on top.">
            <Range
              id="set-outvol"
              min={OUTPUT_VOLUME_RANGE[0]}
              max={OUTPUT_VOLUME_RANGE[1]}
              step={5}
              ticks={9}
              value={settings.outputVolume}
              text={`${settings.outputVolume}%`}
              onChange={(v) => set('outputVolume', v)}
            />
          </Row>
          <Check
            label="Noise removal"
            hint="RNNoise removes background noise from each person you hear, whatever their own settings. A little CPU for each person talking."
            checked={settings.outputDenoise}
            onChange={(v) => set('outputDenoise', v)}
          />
          <Check
            label="Even out volumes"
            hint="Brings everyone's speech to the same loudness, so a quiet mic and a loud one play about the same. The volume you set for a person still applies on top."
            checked={settings.outputLevel}
            onChange={(v) => set('outputLevel', v)}
          />
          <Row label="Jitter buffer floor" id="set-jmin" value={`${settings.jitterMinMs} ms`} hint="The least audio held per speaker. Lower is snappier; too low crackles on a busy network.">
            <Range
              id="set-jmin"
              min={JITTER_MIN_RANGE[0]}
              max={JITTER_MIN_RANGE[1]}
              step={10}
              ticks={10}
              value={settings.jitterMinMs}
              text={`${settings.jitterMinMs} ms`}
              onChange={(v) => {
                set('jitterMinMs', v)
                if (settings.jitterMaxMs < v + 20) set('jitterMaxMs', v + 20)
              }}
            />
          </Row>
          <Row label="Jitter buffer ceiling" id="set-jmax" value={`${settings.jitterMaxMs} ms`} hint="The most it may grow to on a bad connection before it drops audio to catch up.">
            <Range
              id="set-jmax"
              min={JITTER_MAX_RANGE[0]}
              max={JITTER_MAX_RANGE[1]}
              step={20}
              ticks={11}
              value={settings.jitterMaxMs}
              text={`${settings.jitterMaxMs} ms`}
              onChange={(v) => set('jitterMaxMs', Math.max(v, settings.jitterMinMs + 20))}
            />
          </Row>
        </Advanced>
      ) : null}
    </Group>
  )
}

/* ──────────────────────────────────────────────────────────────── Playback -- */

function PlaybackSection({ settings, set, touch }: CommonProps & { touch: boolean }) {
  return (
    <>
      <OutputGroup settings={settings} set={set} touch={touch} />
      <Group title="Placement">
        <PositionalCheck settings={settings} set={set} />
      </Group>
    </>
  )
}

/** Positional audio follows the server's suggestion until you set it; "Follow server" undoes that. */
function PositionalCheck({ settings, set }: CommonProps) {
  const suggested = useApp((s) => s.config?.suggestPositional ?? false)
  const mode = settings.positionalAudio
  const on = mode === 'auto' ? suggested : mode === 'on'
  return (
    <Check
      label="Positional audio"
      hint={
        <>
          Places each voice around you by the position its app reports. Positions come from apps (a game, a map) using this page&apos;s
          window.mumbleNeo API; a browser cannot read them from games on its own.{' '}
          {mode === 'auto' ? (
            `Following the server's suggestion (${suggested ? 'on' : 'off'}).`
          ) : (
            <>
              Set by you; the server suggests {suggested ? 'on' : 'off'}.{' '}
              <button type="button" className="set-link" onClick={() => set('positionalAudio', 'auto')}>
                Follow server
              </button>
            </>
          )}
        </>
      }
      checked={on}
      onChange={(v) => set('positionalAudio', v ? 'on' : 'off')}
    />
  )
}

/* ─────────────────────────────────────────────────────────────────── Video -- */

const CAMERA_SEND_OPTIONS: SelectOption<CameraQualitySetting>[] = CAMERA_QUALITY_ORDER.map((q) => ({ value: q, label: CAMERA_QUALITY_INFO[q].label, hint: CAMERA_QUALITY_INFO[q].send }))
const CAMERA_VIEW_OPTIONS: SelectOption<CameraQualitySetting>[] = CAMERA_QUALITY_ORDER.map((q) => ({ value: q, label: CAMERA_QUALITY_INFO[q].label, hint: CAMERA_QUALITY_INFO[q].view }))

function VideoSection({ settings, set, touch }: CommonProps & { touch: boolean }) {
  return (
    <>
      <Group title="Your camera">
        <DeviceRow
          label="Camera"
          id="set-camdev"
          hint="Requires camera permission. Changing it while your camera is on switches to the new one."
          value={settings.cameraDeviceId}
          onChange={(v) => set('cameraDeviceId', v)}
          kind="videoinput"
          touch={touch}
        />
        <Row label="Camera quality" id="set-camq" hint="The most you send. Below it, the picture adapts to your connection by itself: bitrate first, then frame rate, then size.">
          <Select
            id="set-camq"
            labelledBy="set-camq-l"
            aria-describedby="set-camq-h"
            className="set-select"
            touch={touch}
            value={settings.cameraQuality}
            options={CAMERA_SEND_OPTIONS}
            onChange={(v) => set('cameraQuality', v)}
          />
        </Row>
      </Group>
      <Group title="Other people’s cameras">
        <Row label="Incoming video quality" id="set-camview" hint="The most you receive of each camera. Auto sizes it to the tile it is shown in, which saves bandwidth in a grid.">
          <Select
            id="set-camview"
            labelledBy="set-camview-l"
            aria-describedby="set-camview-h"
            className="set-select"
            touch={touch}
            value={settings.cameraViewQuality}
            options={CAMERA_VIEW_OPTIONS}
            onChange={(v) => set('cameraViewQuality', v)}
          />
        </Row>
        <Check
          label="Show cameras automatically"
          hint="Cameras in your channel appear above the chat by themselves. Off: click the camera mark beside a name to show that one."
          checked={settings.cameraAutoShow}
          onChange={(v) => set('cameraAutoShow', v)}
        />
      </Group>
    </>
  )
}

/* ─────────────────────────────────────────────────────────────── Shortcuts -- */

function ShortcutsSection({ settings }: { settings: Settings }) {
  return (
    <>
      <Group title="Fixed keys">
        <Row label="Mute and deafen" id="set-keys-md" hint="Toggle your microphone, or everything you hear.">
          <span className="set-keys" id="set-keys-md">
            <kbd className="set-kbd">M</kbd>
            <kbd className="set-kbd">D</kbd>
          </span>
        </Row>
      </Group>
      <Group title="Whisper and shout">
        <p className="set-text">
          {settings.voiceTargets.length
            ? 'Hold a key to talk to these targets instead of your channel.'
            : 'Hold a key to talk to chosen people or channels instead of your own channel. None set up yet.'}
        </p>
        {settings.voiceTargets.length ? (
          <ul className="set-list set-bindings">
            {settings.voiceTargets.map((b) => (
              <li key={b.id}>
                <kbd className="set-kbd">{keyLabel(b.key)}</kbd>
                <span className="set-bindings__label">{b.label}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="set-actions">
          <button className="v-btn" type="button" onClick={() => openDialog({ kind: 'voiceTargets' })}>
            Edit targets…
          </button>
        </div>
      </Group>
    </>
  )
}

/* ─────────────────────────────────────────────────────── Text & appearance -- */

const SEND_KEYS: SelectOption<Settings['sendKey']>[] = [
  { value: 'enter', label: 'Enter' },
  { value: 'ctrl-enter', label: 'Ctrl + Enter' },
]

function TextSection({ settings, set, touch }: CommonProps & { touch: boolean }) {
  return (
    <Group title="Messages">
      <Row label="Send message on" id="set-send" hint="Enter is the usual; Ctrl + Enter suits longer text.">
        <Select
          id="set-send"
          labelledBy="set-send-l"
          aria-describedby="set-send-h"
          className="set-select set-select--short"
          touch={touch}
          value={settings.sendKey}
          options={SEND_KEYS}
          onChange={(v) => set('sendKey', v)}
        />
      </Row>
      <Check
        label="Notification sound"
        hint="A short beep when a message arrives while this tab is in the background."
        checked={settings.notifySound}
        onChange={(v) => set('notifySound', v)}
      />
      <Check
        label="Join and leave sounds"
        hint="A rising chime when someone enters your channel, a falling one when they leave."
        checked={settings.presenceSound}
        onChange={(v) => set('presenceSound', v)}
      />
      <Check label="Highlight mentions" hint="Tints messages that mention your display name." checked={settings.highlightMentions} onChange={(v) => set('highlightMentions', v)} />
      <Check
        label="Message grouping"
        hint="Tucks consecutive messages from one author within 5 minutes."
        checked={settings.groupMessages}
        onChange={(v) => set('groupMessages', v)}
      />
    </Group>
  )
}

const THEME_OPTIONS: SelectOption<ThemeChoice>[] = [
  { value: 'system', label: 'System default' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

function AppearanceSection({ settings, set, touch }: CommonProps & { touch: boolean }) {
  const pct = `${100 + settings.textScale * 10}%`
  return (
    <>
      <Group title="Theme">
        <Row label="Theme" id="set-theme" hint="System default follows your device's light or dark mode.">
          <Select
            id="set-theme"
            labelledBy="set-theme-l"
            aria-describedby="set-theme-h"
            className="set-select set-select--short"
            touch={touch}
            value={settings.theme}
            options={THEME_OPTIONS}
            onChange={(v) => set('theme', v)}
          />
        </Row>
      </Group>
      <Group title="Readability">
        <Row label="Text size" id="set-scale" value={pct} hint="Scales the whole interface.">
          <Range id="set-scale" min={0} max={4} step={1} ticks={5} value={settings.textScale} text={pct} onChange={(v) => set('textScale', v as Settings['textScale'])} />
        </Row>
        <Check
          label="Reduce motion"
          hint="Removes transitions. The speaking ring still appears; it just stops fading."
          checked={settings.reduceMotion}
          onChange={(v) => set('reduceMotion', v)}
        />
        <Check
          label="Always show member list"
          hint="Keeps the member list in the layout down to tablet width instead of moving it into a drawer."
          checked={settings.alwaysShowMembers}
          onChange={(v) => set('alwaysShowMembers', v)}
        />
      </Group>
    </>
  )
}

/* ──────────────────────────────────────────────────────────────── Identity -- */

function IdentitySection() {
  const identity = useIdentity()
  const connected = useApp((s) => s.status.phase === 'connected')
  const [copied, setCopied] = useState(false)
  const fingerprint = identity?.fingerprint
  return (
    <>
      <Group title="This browser's key">
        <Row
          label="Fingerprint"
          id="set-fp"
          hint="SHA-256 of your public key. Registration, bans and admin rights attach to it. The private key never leaves this browser."
        >
          <span className="set-value set-value--mono set-value--wrap" id="set-fp">
            {fingerprint ? formatFingerprint(fingerprint) : '—'}
          </span>
          {fingerprint && navigator.clipboard ? (
            <button
              type="button"
              className="v-btn"
              onClick={() => {
                void navigator.clipboard.writeText(fingerprint).then(() => setCopied(true), () => undefined)
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          ) : null}
        </Row>
        <Row label="Created" id="set-created" hint="When this browser made its key pair.">
          <span className="set-value" id="set-created">
            {identity?.created ? new Date(identity.created).toLocaleString() : '—'}
          </span>
        </Row>
        <div className="set-note set-note--warn" role="note">
          <WarningIcon />
          <span>
            <strong>Clearing this site&apos;s data deletes the key for good.</strong> A registered account then has to be linked again
            from another browser (or by an admin). Link a second browser before you rely on one.
          </span>
        </div>
      </Group>
      <Group title="Linked browsers">
        <p className="set-text">Register, link another browser with a one-time code, or remove a lost one.{connected ? '' : ' Needs a connection.'}</p>
        <div className="set-actions">
          <button className="v-btn" type="button" disabled={!connected} onClick={() => openDialog({ kind: 'identity' })}>
            Manage…
          </button>
        </div>
      </Group>
    </>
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
    <Group title={`Tokens for ${server || 'this server'}`}>
      <p className="set-text">
        Applied as soon as you change them.{others ? ` ${others} other server${others === 1 ? ' has' : 's have'} tokens saved too.` : ''}
      </p>
      <ul className="set-list set-tokens" aria-label="Access tokens">
        {tokens.length === 0 ? <li className="set-tokens__empty">No tokens yet.</li> : null}
        {tokens.map((t) => (
          <li className="set-tokens__item" key={t}>
            <code>{t}</code>
            <button className="v-btn" type="button" aria-label={`Remove token ${t}`} onClick={() => save(tokens.filter((x) => x !== t))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <form
        className="set-tokens__add"
        onSubmit={(e) => {
          e.preventDefault()
          add()
        }}
      >
        <input
          className="v-field"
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
        <button className="v-btn" type="submit" disabled={!value || full}>
          Add
        </button>
      </form>
    </Group>
  )
}

/* ────────────────────────────────────────────────────────────── Connection -- */

function ConnectionSection({ onReset }: { onReset: () => void }) {
  const stats = useStats()
  const connected = useApp((s) => s.status.phase === 'connected')
  const [forgot, setForgot] = useState(false)
  return (
    <>
      <Group title="Session">
        <Row
          label="Transport"
          id="set-transport"
          hint={
            stats?.transport === 'relay'
              ? 'UDP did not reach the server, so control, voice and blobs ride one WebSocket over HTTPS. Every reconnect tries QUIC first.'
              : 'Control, voice and blobs all ride one QUIC connection.'
          }
        >
          <span className="set-value" id="set-transport">
            {stats?.transport === 'relay' ? 'Relay (TCP)' : 'QUIC'}
            {stats?.fallbackStream ? ' (stream fallback)' : ''}
          </span>
        </Row>
        <Row label="Codec" id="set-codec" hint="Encoded and decoded in the browser by WebCodecs; never re-encoded on the way.">
          <span className="set-value" id="set-codec">
            opus 20 ms
          </span>
        </Row>
        <Row
          label="Connection diagnostics"
          id="set-diag"
          hint={
            connected && stats
              ? `RTT ${stats.rttMs !== undefined ? Math.round(stats.rttMs) : '—'} ms to the server, voice ${stats.voiceRttMs !== undefined ? Math.round(stats.voiceRttMs) : '—'} ms.`
              : 'Not connected. The panel shows the last counters it received.'
          }
        >
          <button id="set-diag" className="v-btn" type="button" onClick={() => setUi({ view: 'conversation', diagnosticsOpen: true })}>
            Open panel
          </button>
        </Row>
      </Group>
      <Group title="Stored data">
        <Row label="Saved passwords" id="set-forget" hint="Removes every server password this browser remembered.">
          <button
            id="set-forget"
            className="v-btn"
            type="button"
            onClick={() => {
              forgetPasswords()
              setForgot(true)
            }}
          >
            {forgot ? 'Forgotten' : 'Forget passwords'}
          </button>
        </Row>
        <Row label="All settings" id="set-reset" hint="Puts every setting on these pages back to its default. Your identity and tokens stay.">
          <button id="set-reset" className="v-btn" type="button" onClick={onReset}>
            Reset to defaults
          </button>
        </Row>
      </Group>
    </>
  )
}

/* ──────────────────────────────────────────────────────────── Diagnostics -- */

function DiagnosticsSection() {
  const stats = useStats()
  const users = useApp((s) => s.users)
  const speakers = Object.entries(stats?.speakers ?? {})
  return (
    <Group title="Speakers">
      {speakers.length === 0 ? (
        <p className="set-text">Nobody is being played right now. Rows appear while someone talks.</p>
      ) : (
        <div className="set-table-scroll">
          <table className="set-table">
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
      )}
    </Group>
  )
}

/* ───────────────────────────────────────────────────────────────── controls -- */

/**
 * The live input level as a Vista progress bar. The mark is the open
 * threshold: yours, or with auto-enhance input the one the engine is using
 * (it moves on its own), and the readout adds the gain and noise floor the
 * engine is working with. The bar is grey until the gate opens: green means
 * speaking and nothing else.
 */
function LevelMeter({ auto, vad, thresholdDb }: { auto: boolean; vad: boolean; thresholdDb: number }) {
  const level = useLevel()
  const shownDb = auto ? (level.thresholdDb ?? thresholdDb) : thresholdDb
  const levelPct = Math.max(0, Math.min(100, dbToFraction(level.db) * 100))
  const thresholdPct = Math.max(0, Math.min(100, dbToFraction(shownDb) * 100))
  const state = level.clip ? 'Clipping' : level.open ? 'Talking' : !vad ? 'Mic closed' : auto ? 'Listening' : 'Quiet'
  const peak = `${level.db > 0 ? '+' : '−'}${Math.abs(Math.round(level.db))}`
  const readout = (
    <>
      Peak <span className="set-meter__peak">{peak}</span> dBFS
      {auto ? (
        <>
          {' · '}
          <span className="set-meter__auto">
            Gain {fmtDb(level.gainDb ?? 0)}
            {level.noiseDb !== undefined ? ` · Noise ${fmtDb(level.noiseDb)}` : ''}
          </span>
        </>
      ) : null}
      {level.clip ? (auto ? ' · turning down' : ' · lower the input gain') : vad ? ' · the mark is where your mic opens' : ''}
    </>
  )
  return (
    <Row label="Mic level" id="set-level" value={state} valueClass={level.clip ? 'is-warn' : undefined} hint={readout} hintClass="set-meter__readout">
      <div
        id="set-level"
        className={`v-progress v-progress--static set-meter${level.open ? ' is-open' : ''}`}
        role="meter"
        aria-labelledby="set-level-l"
        aria-describedby="set-level-h"
        aria-valuemin={LEVEL_MIN_DB}
        aria-valuemax={LEVEL_MAX_DB}
        aria-valuenow={Math.max(LEVEL_MIN_DB, Math.min(LEVEL_MAX_DB, Math.round(level.db)))}
        aria-valuetext={`${peak} dBFS, ${state.toLowerCase()}`}
      >
        <div className="v-progress__fill" style={{ width: `${levelPct}%` }} />
        {vad ? <div className="set-meter__mark" style={{ left: `${thresholdPct}%` }} aria-hidden="true" /> : null}
      </div>
    </Row>
  )
}

/** A Vista trackbar with tick marks; its value shows in the row's third column. */
function Range(props: { id: string; min: number; max: number; step: number; ticks: number; value: number; text: string; onChange: (v: number) => void }) {
  const { id, min, max, step, ticks, value, text, onChange } = props
  return (
    <div className="set-range">
      <input
        id={id}
        className="v-range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-describedby={`${id}-h`}
        aria-valuetext={text}
        onChange={(e) => onChange(Number(e.currentTarget.value))}
      />
      <div className="v-ticks set-ticks" aria-hidden="true" style={{ ['--set-ticks' as string]: ticks }} />
    </div>
  )
}

/**
 * Audio device picker. Labels are empty until a permission has been granted
 * once, which the browser enforces; a remembered device that is gone falls
 * back to the default instead of silently selecting nothing.
 */
function DeviceRow(props: { label: string; id: string; hint: string; value: string; onChange: (v: string) => void; kind: MediaDeviceKind; touch: boolean }) {
  const { label, id, hint, value, onChange, kind, touch } = props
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
        if (!cancelled) setError('Devices are unavailable.')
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
  const options: SelectOption[] = deviceChoices(devices, kind)
  const shownHint = [hint, missing ? 'The remembered device is no longer connected.' : '', error ?? ''].filter(Boolean).join(' ')
  return (
    <Row label={label} id={id} hint={shownHint}>
      <Select
        id={id}
        labelledBy={`${id}-l`}
        aria-describedby={`${id}-h`}
        className="set-select"
        touch={touch}
        value={missing ? '' : value}
        options={options}
        onChange={onChange}
      />
    </Row>
  )
}

/** The panel of a side's manual controls, shown while its auto-enhance is off. */
function Advanced({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <div className="set-adv v-reveal" role="group" aria-labelledby={id}>
      <div className="set-adv__title" id={id}>
        {title}
      </div>
      {children}
    </div>
  )
}
