// The voice bar, the conversation window's footer: you (your avatar with
// the speaking border, your name, and under it your role and channel, its
// tooltip carrying the connection's health), the mic activation badge while
// a push-to-talk mode is on (hidden for voice activity, the default, and
// where the bar has no room), then the controls
// you actually need: Mute and Deafen (square, icon-only, latched), the
// Auto-enhance menu (input / output), REC where the server allows it, screen
// sharing, and Disconnect. A toggle whose state you cannot see is a toggle
// you get wrong, so mute and deafen are latched buttons. They are
// independent: deafening only stops what you hear, you can still talk.
//
// Camera is a split button like Mute: the toggle and a caret with the
// cameras and the quality (components/Camera.tsx).
//
// Screen sharing works like REC: a latched button, shown while the server
// allows sharing (its state and action come from useShareCommand). Starting
// opens a small panel with the Share audio checkbox and the mode (High
// quality / Fast, a segmented control), both remembered, and the button whose
// click opens the browser's screen picker;
// while live, a second latched button turns share audio on and off, and a
// text button names the mode ("HQ" / "Fast") and opens the same panel to
// switch it (the share restarts; viewers keep watching). Below 400px there
// is no room for both live buttons: the share audio button gives way and its
// switch moves into that panel. A button that cannot act stays focusable
// (aria-disabled) and says why in its tooltip.
//
// Your avatar is a menu button: Change profile photo… picks an image and
// opens the avatar dialog with it, on its crop (the same dialog as Settings
// and the server menu: you frame it, see the size, then Upload), and Remove
// photo while you have one.

import { useEffect, useRef } from 'react'
import { ROOT_CHANNEL, type User } from '../contracts/domain'
import type { ConnectionStatus, EngineStats, ShareMode, TransmitState, TransportPath } from '../contracts/engine'
import { appStore, permissionKnown, selfUser, useApp } from '../state/app'
import { openDialog } from '../state/dialogs'
import { useEngine } from '../state/engine'
import { leave } from '../state/joinMemory'
import type { AppEngine } from '../engineFactory'
import { setRecording, useLocalRecording } from '../state/recording'
import {
  SHARE_MODE_INFO,
  isChromium,
  ownShare,
  setSharingAudio,
  setSharingMode,
  shareBlocker,
  startSharing,
  stopSharing,
  useLocalShare,
  useShareSupport,
} from '../state/share'
import { roleOf, type Role } from '../state/role'
import { useStats } from '../state/stats'
import { createStore, useStore } from '../state/store'
import { useTalking } from '../state/talking'
import { AUTO_ENHANCE_KEY } from '../settings/autoEnhance'
import { micModeBadge } from '../settings/micModes'
import { setSetting } from '../settings/store'
import { useSetting } from '../settings/useSettings'
import { Caret, DockItem, Menu, type MenuEntry } from '../vista'
import { Avatar } from './Avatar'
import { CameraControls } from './Camera'
import { DeviceMenu } from './DeviceMenu'
import { Glyph } from './convIcons'
import { AVATAR_ACCEPT, removeAvatar } from './dialogs/avatarUpload'
import { errorContext } from './dialogs/resultText'
import { ensurePermissions } from './menus'

/** RTT above this is shown as a quality warning (amber). */
export const RTT_WARN_MS = 250

export interface TileStatus {
  /** "connected · 18 ms": the part before " · " is dropped on narrow screens. */
  label: string
  detail: string
  tone: 'ok' | 'warn' | 'bad'
}

/** The session's path as the UI names it. */
export function pathLabel(path: TransportPath): string {
  return path === 'relay' ? 'Relay (TCP)' : 'QUIC'
}

export function tileStatus(status: ConnectionStatus, stats: EngineStats | null, listenOnly: boolean): TileStatus {
  switch (status.phase) {
    case 'connected': {
      if (!stats) return { label: listenOnly ? 'listen only' : 'connected', detail: 'Waiting for the first stats report', tone: 'ok' }
      const rtt = stats.rttMs !== undefined ? `${Math.round(stats.rttMs)} ms` : ''
      const head = listenOnly ? 'listen only' : stats.fallbackStream ? 'stream fallback' : 'connected'
      // The relay is a healthy connection (voice rides TCP, the label says so); only a slow
      // round trip or the stream fallback is a quality warning.
      const relay = stats.transport === 'relay'
      const warn = (stats.rttMs ?? 0) > RTT_WARN_MS || Boolean(stats.fallbackStream)
      // "connected · relay · 18 ms": narrow screens drop the head and keep "relay · 18 ms".
      const parts = [head, ...(relay ? ['relay'] : []), ...(rtt ? [rtt] : [])]
      return {
        label: parts.join(' · '),
        detail:
          `${pathLabel(stats.transport)}` +
          (relay
            ? stats.fallbackReason
              ? ` (everything rides a WebSocket over HTTPS; QUIC was not used: ${stats.fallbackReason})`
              : ' (UDP did not reach the server; everything rides a WebSocket over HTTPS)'
            : '') +
          `${stats.fallbackStream ? ' (voice on the fallback stream, not datagrams)' : ''}: ` +
          `sent ${stats.datagramsSent}, received ${stats.datagramsRecv}, encoded ${stats.framesEncoded}` +
          (stats.voiceRttMs !== undefined ? `; voice RTT ${Math.round(stats.voiceRttMs)} ms` : ''),
        tone: warn ? 'warn' : 'ok',
      }
    }
    case 'reconnecting':
      return { label: `reconnecting · attempt ${status.attempt}`, detail: status.lastError.message, tone: 'bad' }
    case 'idle':
      return { label: 'not connected', detail: status.error?.message ?? '', tone: 'bad' }
    case 'unsupported':
      return { label: 'unsupported browser', detail: status.missing.join(', '), tone: 'bad' }
    default:
      return { label: 'connecting…', detail: status.phase, tone: 'warn' }
  }
}

/**
 * The line under your name while connected: "Admin · Lobby", "Moderator ·
 * Squad A", or just "Lobby" for everyone else; listen-only says so first.
 * Null otherwise: then the line shows the connection state (tileStatus).
 */
export function selfLine(status: ConnectionStatus, listenOnly: boolean, role: Role | null, channel: string): string | null {
  if (status.phase !== 'connected') return null
  return [...(listenOnly ? ['Listen only'] : []), ...(role ? [role] : []), channel].join(' · ')
}

/** The full connection state for a tooltip: "Connected · 18 ms. QUIC: sent …". */
export function statusTitle(st: TileStatus): string {
  const label = st.label.charAt(0).toUpperCase() + st.label.slice(1)
  return st.detail ? `${label}. ${st.detail}` : label
}

/** Flips self-mute only; deafen is left as it is. */
export function toggleMute(u: Pick<User, 'selfMute'>): TransmitState {
  return { selfMute: !u.selfMute }
}

/** Flips self-deafen only; you keep talking unless you also mute. */
export function toggleDeaf(u: Pick<User, 'selfDeaf'>): TransmitState {
  return { selfDeaf: !u.selfDeaf }
}

/** The photo menu: change, and remove while you have one. */
export function photoMenuEntries(hasPhoto: boolean, onChange: () => void, onRemove: () => void): MenuEntry[] {
  return [
    { label: 'Change profile photo…', icon: <Glyph name="camera" size={14} />, onSelect: onChange },
    ...(hasPhoto ? [{ label: 'Remove photo', onSelect: onRemove }] : []),
  ]
}

/** Your avatar on the voice bar, as the button of its photo menu. */
function PhotoMenu({ self, speaking }: { self: User; speaking: boolean }) {
  const engine = useEngine()
  const fileRef = useRef<HTMLInputElement>(null)
  const items = photoMenuEntries(
    Boolean(self.avatarHash?.length),
    // Inside the item's click or key press: the picker needs the user gesture.
    () => fileRef.current?.click(),
    () => void removeAvatar(engine, errorContext(appStore.get())),
  )
  return (
    <>
      <Menu
        label="Profile photo"
        placement="up"
        className="conv-photomenu"
        items={items}
        trigger={(p) => (
          <button className="conv-footer__photo" type="button" aria-label="Your profile photo" title="Change profile photo" {...p}>
            <Avatar name={self.name} session={self.session} avatarHash={self.avatarHash} speaking={speaking} live={Boolean(self.screenShare)} size="large" />
          </button>
        )}
      />
      <input
        ref={fileRef}
        type="file"
        accept={AVATAR_ACCEPT}
        className="v-sr-only"
        tabIndex={-1}
        aria-hidden="true"
        data-photo-file=""
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          // Cleared, so picking the same file again still fires.
          e.currentTarget.value = ''
          if (f) openDialog({ kind: 'avatar', file: f })
        }}
      />
    </>
  )
}

export function UserTile({ listenOnly }: { listenOnly: boolean }) {
  const engine = useEngine()
  const self = useApp(selfUser)
  const status = useApp((s) => s.status)
  const stats = useStats()
  const audioAuto = useSetting('audioAuto')
  const outputAuto = useSetting('outputAuto')
  const micMode = useSetting('micMode')
  const pttKey = useSetting('pttKey')
  const speaking = useTalking(self?.session ?? -1) !== null
  const allowRecording = useApp((s) => s.config?.allowRecording ?? false)
  const recordingFile = useLocalRecording()
  const channelId = self?.channel ?? ROOT_CHANNEL
  const role = useApp((s) => roleOf(s, channelId))
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  // The root reads as the server's name, as in the channel tree.
  const channelName = useApp((s) => {
    const ch = s.channels.get(channelId)
    return !ch || ch.parent === null ? serverName : ch.name || 'Unnamed'
  })
  const connected = status.phase === 'connected'
  const rootKnown = useApp((s) => permissionKnown(s, ROOT_CHANNEL))
  const channelKnown = useApp((s) => permissionKnown(s, channelId))
  // The role needs both masks; menus only ask for them when they open.
  useEffect(() => {
    if (!connected) return
    ensurePermissions(engine, ROOT_CHANNEL)
    ensurePermissions(engine, channelId)
  }, [engine, connected, channelId, rootKnown, channelKnown])
  if (!self) return null

  const muted = self.selfMute
  const deaf = self.selfDeaf
  const st = tileStatus(status, stats, listenOnly)
  const title = statusTitle(st)
  const line = selfLine(status, listenOnly, role, channelName)
  const [head, ...rest] = st.label.split(' · ')
  const tail = rest.join(' · ')
  const badge = micModeBadge(micMode, pttKey)

  return (
    <footer className="conv-footer user-tile" aria-label="Your voice">
      <div className="conv-footer__you" title={title}>
        <PhotoMenu self={self} speaking={speaking && !muted} />
        <div className="conv-footer__text">
          <div className="conv-footer__name">
            <span className="conv-footer__label">{self.name}</span>
            {self.mute ? (
              <span className="conv-tag is-own" title="A moderator muted you">
                server muted
              </span>
            ) : self.suppress ? (
              <span className="conv-tag is-own" title="You cannot speak in this channel (no Speak permission, or a moderator suppressed you)">
                suppressed
              </span>
            ) : null}
          </div>
          <div className={`conv-footer__status user-tile-sub${line === null ? ` is-${st.tone}` : ''}`} title={title}>
            {line !== null ? (
              <span className="conv-footer__status-text">{line}</span>
            ) : tail ? (
              <>
                <span className="conv-footer__status-long">{head} · </span>
                {tail}
              </>
            ) : (
              head
            )}
          </div>
        </div>
      </div>

      <div className="conv-footer__mid">
        {badge ? (
          <div className="conv-txbadge" role="status" aria-label={`Voice activation: ${badge.name}`} title={`Voice activation: ${badge.name}, ${badge.hint}`}>
            <Glyph name="mic" size={14} />
            <span className="conv-txbadge__name">{badge.name}</span>
            <span className="conv-txbadge__hint">{badge.hint}</span>
          </div>
        ) : null}
      </div>

      <div className="conv-footer__controls">
        <span className="conv-split">
          <button
            className="v-btn v-btn--icon conv-sq conv-sq--toggle conv-split__main"
            type="button"
            onClick={() => engine.setTransmit(toggleMute(self))}
            aria-pressed={muted}
            aria-label="Mute"
            title={muted ? 'Unmute (M)' : 'Mute (M)'}
          >
            <Glyph name={muted ? 'mic-off' : 'mic'} />
          </button>
          <DeviceMenu kind="audioinput" />
        </span>
        <span className="conv-split">
          <button
            className="v-btn v-btn--icon conv-sq conv-sq--toggle conv-split__main"
            type="button"
            onClick={() => engine.setTransmit(toggleDeaf(self))}
            aria-pressed={deaf}
            aria-label="Deafen"
            title={deaf ? 'Undeafen (D)' : 'Deafen (D)'}
          >
            <Glyph name={deaf ? 'headphones-off' : 'headphones'} />
          </button>
          <DeviceMenu kind="audiooutput" />
        </span>
        <Menu
          label="Auto-enhance"
          placement="up"
          trigger={(p) => (
            <button className="v-btn conv-foot-btn" type="button" title="Auto-enhance: automatic noise removal and levels" {...p}>
              <Glyph name="enhance" />
              <span className="conv-lbl">Auto-enhance</span>
              <Caret />
            </button>
          )}
          items={[
            {
              kind: 'checkbox',
              label: 'Input',
              hint: 'your microphone',
              checked: audioAuto,
              onChange: (on) => setSetting(AUTO_ENHANCE_KEY.input, on),
            },
            {
              kind: 'checkbox',
              label: 'Output',
              hint: 'what you hear',
              checked: outputAuto,
              onChange: (on) => setSetting(AUTO_ENHANCE_KEY.output, on),
            },
          ]}
        />
        {allowRecording || self.recording ? (
          <button
            className="v-btn v-btn--icon conv-sq conv-sq--rec"
            type="button"
            onClick={() => void setRecording(engine, !self.recording)}
            aria-pressed={self.recording}
            aria-label="Recording"
            title={
              self.recording
                ? `Stop recording${recordingFile ? ' (saves the file)' : ''}. Everyone sees that you are recording.`
                : 'Record: everyone sees a REC flag next to your name'
            }
          >
            <Glyph name="rec" />
          </button>
        ) : null}
        <CameraControls />
        <ShareControls self={self} />
        <button className="v-btn conv-foot-btn" type="button" onClick={() => leave(engine)} title="Disconnect" aria-label="Disconnect">
          <Glyph name="power" className="conv-glyph--danger" />
          <span className="conv-lbl">Disconnect</span>
        </button>
      </div>
    </footer>
  )
}

/** Which share panel is open ('start': before a share; 'live': the mode switch), shared by the share buttons. */
const sharePanelStore = createStore<'start' | 'live' | null>(null)
const setPanel = (next: 'start' | 'live' | null | ((p: 'start' | 'live' | null) => 'start' | 'live' | null)) => sharePanelStore.set(next)

/** The share button that opens the start panel (focus returns to it). */
const SHARE_OPENERS = '[data-share-toggle]'

export interface ShareCommand {
  /** False while the server does not allow sharing (and you are not sharing). */
  visible: boolean
  /** Sharing, or starting to. */
  pressed: boolean
  /** Why it cannot start now, or null. */
  blocked: string | null
  title: string
  onClick: () => void
}

/** The Share screen button's state and action: start (opens the panel), cancel, or stop. */
export function useShareCommand(): ShareCommand {
  const engine = useEngine()
  const self = useApp(selfUser)
  const local = useLocalShare()
  const support = useShareSupport()
  const enabled = useApp((s) => s.config?.screenShare.enabled ?? false)
  const blocked = useApp((s) => shareBlocker(s, support))
  const own = ownShare(local, self)
  const title =
    own.phase === 'live'
      ? 'Stop sharing your screen'
      : own.phase === 'starting'
        ? 'Starting your screen share… (click to cancel)'
        : (blocked ?? 'Share your screen with this channel')
  return {
    visible: enabled || own.phase !== 'idle',
    pressed: own.phase !== 'idle',
    blocked: own.phase === 'idle' ? blocked : null,
    title,
    onClick: () => shareClick(engine, own.phase !== 'idle', blocked),
  }
}

function shareClick(engine: AppEngine, active: boolean, blocked: string | null): void {
  if (active) {
    setPanel(null)
    stopSharing(engine)
  } else if (!blocked) setPanel((v) => (v === 'start' ? null : 'start'))
}

/**
 * Share screen, share audio (while live) and the mode (while live), and the
 * panels they open. `dock`: the phone's segmented voice dock, which has room
 * for the share and mode segments only; share audio moves into the mode panel.
 */
export function ShareControls({ self, dock = false }: { self: User; dock?: boolean }) {
  const engine = useEngine()
  const local = useLocalShare()
  const cmd = useShareCommand()
  const shareAudio = useSetting('shareAudio')
  const shareMode = useSetting('shareMode')
  const panel = useStore(sharePanelStore, (p) => p)
  const own = ownShare(local, self)
  // A live share that is restarting (a mode switch, a reconnect) keeps its mode button.
  const wasLive = useRef(false)
  if (own.phase === 'live') wasLive.current = true
  else if (own.phase === 'idle') wasLive.current = false
  // A panel left open when the share ends (or never could start) goes with it.
  useEffect(() => {
    if (panel === 'live' && own.phase === 'idle') setPanel(null)
  }, [panel, own.phase])
  if (!cmd.visible) return null
  const liveMode: ShareMode | null = own.phase === 'live' ? own.mode : wasLive.current ? shareMode : null

  const toggleProps = {
    'data-share-toggle': true,
    onClick: cmd.onClick,
    'aria-pressed': cmd.pressed,
    'aria-disabled': cmd.blocked !== null ? true : undefined,
    'aria-busy': own.phase === 'starting' || undefined,
    'aria-expanded': own.phase === 'idle' ? panel === 'start' : undefined,
    'aria-label': 'Share screen',
    title: cmd.title,
  } as const
  const modeProps = liveMode
    ? {
        'data-share-mode': liveMode,
        'aria-expanded': panel === 'live',
        'aria-label': `Share mode: ${SHARE_MODE_INFO[liveMode].label}`,
        title: `Share mode: ${SHARE_MODE_INFO[liveMode].label}${own.phase === 'live' ? `, ${own.framerate} fps` : ''} (click to change)`,
        onClick: () => setPanel((v) => (v === 'live' ? null : 'live')),
      }
    : null

  return (
    <div className="conv-share share-controls">
      {dock ? (
        <DockItem icon={<Glyph name="screen" size={20} />} label={cmd.pressed ? 'Stop' : 'Share'} {...toggleProps} />
      ) : (
        <button className="v-btn conv-foot-btn" type="button" {...toggleProps}>
          <Glyph name="screen" />
          <span className="conv-lbl">Share screen</span>
        </button>
      )}
      {liveMode && modeProps && dock ? (
        <DockItem icon={<span className="phone-dock__mode">{SHARE_MODE_INFO[liveMode].short}</span>} label="Mode" {...modeProps} />
      ) : null}
      {own.phase === 'live' && !dock ? (
        <button
          className="v-btn v-btn--icon conv-sq conv-share__audio"
          type="button"
          data-share-audio
          aria-pressed={own.hasAudio}
          aria-disabled={own.audioCaptured ? undefined : true}
          aria-label="Share audio"
          title={
            !own.audioCaptured
              ? 'This share was started without audio. To add it, stop and share again with “Share audio” checked.'
              : own.hasAudio
                ? 'Share audio: on (click to stop sending it)'
                : 'Share audio: off (click to send it again)'
          }
          onClick={() => {
            if (own.audioCaptured) void setSharingAudio(engine, !own.hasAudio)
          }}
        >
          <Glyph name={own.hasAudio ? 'speaker' : 'speaker-off'} />
        </button>
      ) : null}
      {liveMode && modeProps && !dock ? (
        <button className="v-btn conv-foot-btn conv-share__mode" type="button" {...modeProps}>
          {SHARE_MODE_INFO[liveMode].short}
        </button>
      ) : null}
      {panel === 'start' && own.phase === 'idle' && !cmd.blocked ? (
        <SharePanel
          shareAudio={shareAudio}
          mode={shareMode}
          onMode={(m) => void setSharingMode(engine, m)}
          onClose={() => setPanel(null)}
          onStart={() => {
            setPanel(null)
            // Inside the click: getDisplayMedia needs the user gesture.
            void startSharing(engine)
          }}
        />
      ) : null}
      {panel === 'live' && liveMode ? (
        <SharePanel
          live
          mode={liveMode}
          onMode={(m) => void setSharingMode(engine, m)}
          onClose={() => setPanel(null)}
          {...(own.phase === 'live'
            ? { liveAudio: { on: own.hasAudio, captured: own.audioCaptured, onToggle: (on: boolean) => void setSharingAudio(engine, on) } }
            : {})}
        />
      ) : null}
    </div>
  )
}

export interface SharePanelProps {
  /** A live share: the mode switch only (share audio has its own button). */
  live?: boolean
  shareAudio?: boolean
  mode: ShareMode
  onMode: (m: ShareMode) => void
  onClose: () => void
  /** Before a share: opens the browser's picker. */
  onStart?: () => void
  /** A live share's audio switch (shown only where the voice bar has no room for its own button). */
  liveAudio?: { on: boolean; captured: boolean; onToggle: (on: boolean) => void }
  /** Whether this is a Chromium-based browser; elsewhere, before a share, the panel warns. */
  chromium?: boolean
}

const MODES: ShareMode[] = ['quality', 'fast']

/**
 * Before a share: Share audio, the mode, and the button that opens the
 * browser's picker. While live: the mode, switched at once.
 */
export function SharePanel({ live = false, shareAudio = false, mode, onMode, onClose, onStart, liveAudio, chromium = isChromium() }: SharePanelProps) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  const opener = live ? '[data-share-mode]' : SHARE_OPENERS

  useEffect(() => {
    const onClose = () => close.current()
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element
      if (ref.current && !ref.current.contains(t) && !t.closest?.(opener)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // Taken (capture phase): an open drawer underneath stays open.
      e.preventDefault()
      onClose()
      document.querySelector<HTMLElement>(opener)?.focus()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    ref.current?.querySelector<HTMLElement>(live ? 'input:checked' : '[data-share-primary]')?.focus()
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [live, opener])

  return (
    <div
      className="conv-flyout conv-share-panel share-panel"
      ref={ref}
      role="dialog"
      aria-label={live ? 'Share mode' : 'Share your screen'}
      data-share-panel={live ? 'live' : 'start'}
    >
      <div className="conv-flyout__title">{live ? 'Share mode' : 'Share your screen'}</div>
      <fieldset className="share-mode">
        <legend className="sr-only">Share mode</legend>
        <div className="conv-seg">
          {MODES.map((m) => (
            <label key={m} title={SHARE_MODE_INFO[m].hint}>
              <input type="radio" name="share-mode" value={m} checked={mode === m} onChange={() => onMode(m)} />
              <span>{SHARE_MODE_INFO[m].label}</span>
            </label>
          ))}
        </div>
        <span className="conv-flyout__hint" data-share-mode-hint>
          {SHARE_MODE_INFO[mode].hint}
          {live ? ' Switching restarts the share; viewers keep watching.' : ''}
        </span>
      </fieldset>
      {live && liveAudio ? (
        <label className="v-check v-check--top conv-share-panel__audio share-panel-live-audio">
          <input
            type="checkbox"
            checked={liveAudio.on}
            disabled={!liveAudio.captured}
            onChange={(e) => liveAudio.onToggle(e.currentTarget.checked)}
          />
          <span>
            Share audio
            <span className="conv-flyout__hint">
              {liveAudio.captured ? 'Sent to viewers while checked.' : 'This share was started without audio: stop and share again to add it.'}
            </span>
          </span>
        </label>
      ) : null}
      {live ? null : (
        <label className="v-check v-check--top conv-share-panel__audio">
          <input type="checkbox" checked={shareAudio} onChange={(e) => setSetting('shareAudio', e.currentTarget.checked)} />
          <span>
            Share audio
            <span className="conv-flyout__hint">The tab’s or the system’s sound, where the browser offers it. Can be paused while sharing.</span>
          </span>
        </label>
      )}
      {live || chromium ? null : (
        <p className="conv-share-panel__warn" role="note" data-share-browser-warning>
          Screen sharing is not very well supported outside Chromium-based browsers (Chrome, Edge, Brave…). The picture or the sound may not
          work in this one.
        </p>
      )}
      <div className="conv-flyout__actions">
        {live ? (
          <button className="v-btn v-btn--default" type="button" data-share-primary onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button className="v-btn" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="v-btn v-btn--default" type="button" data-share-primary onClick={onStart}>
              Choose screen…
            </button>
          </>
        )}
      </div>
    </div>
  )
}
