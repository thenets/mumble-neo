// The conversation on a phone (viewports under 640px; design canvas:
// Mobile, MobileLight): no glass window, the whole screen in the app's theme. From the
// top: the aurora app bar (channels drawer | the channel, its parent and
// head count | people drawer), the notices, the "in voice" strip of tiles,
// the camera grid, the screen viewer and the chat with its composer, and the voice dock
// (Mute, Deafen, Enhance, REC where allowed, Camera, Share, Leave) above the home
// indicator.
//
// The channels drawer slides in from the left and also carries the Server
// and Whisper menus and Settings (the desktop command bar's items); the
// people drawer slides in from the right; Auto-enhance is the one bottom
// sheet. Each is a modal dialog: a scrim behind it, the rest inert, Escape
// and Done close it, focus goes in and comes back to the button that opened
// it. The panels themselves are the desktop ones (ChannelTree, MemberList,
// ChatPanel, ScreenViewer, ShareControls) with touch sizes in phone.css.
//
// The on-screen keyboard: index.html asks for interactive-widget=
// resizes-content, so Chromium shrinks the layout viewport and the composer
// and dock ride above it. Safari ignores that and only shrinks the visual
// viewport; useVisualViewport fits the screen to it there.

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ROOT_CHANNEL, type User } from '../contracts/domain'
import { selfUser, useApp } from '../state/app'
import { showContextMenu } from '../state/contextMenu'
import { openDialog } from '../state/dialogs'
import { useEngine } from '../state/engine'
import { leave } from '../state/joinMemory'
import { setRecording } from '../state/recording'
import { shallowArray } from '../state/store'
import { useTalking } from '../state/talking'
import { CLASSIC_TOOLTIP } from '../state/classic'
import { compareUsers } from '../state/tree'
import { selectUser, setUi, useUi } from '../state/ui'
import { AUTO_ENHANCE_KEY } from '../settings/autoEnhance'
import { setSetting } from '../settings/store'
import { useTheme } from '../settings/theme'
import { useSetting } from '../settings/useSettings'
import { Caret, CheckMark, DockItem, Menu, SegmentedDock } from '../vista'
import { Avatar } from './Avatar'
import { CameraControls, CameraGrid } from './Camera'
import { ChannelTree } from './ChannelTree'
import { ChatPanel } from './ChatPanel'
import { FileDropOverlay } from './FileDrop'
import { useServerMenu, useServerStatusButton, useWhisperMenu, whisperLabel } from './CommandBar'
import { Glyph } from './convIcons'
import { Icon } from './icons'
import { useEscape } from './Drawer'
import { memberStatus, MemberList } from './MemberList'
import { ensurePermissions, userMenu } from './menus'
import { ScreenViewer } from './ScreenViewer'
import { useLongPress } from './useLongPress'
import { ShareControls, toggleDeaf, toggleMute } from './UserTile'

/** Viewports narrower than this get the phone layout (Shell picks it). */
export const PHONE_MAX = 639

type Sheet = 'channels' | 'members' | 'enhance'

export function PhoneWorkspace({ notices, diagnostics }: { notices: ReactNode; diagnostics: ReactNode }) {
  const [sheet, setSheet] = useState<Sheet | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const theme = useTheme()
  const panels = {
    channels: useRef<HTMLDivElement>(null),
    members: useRef<HTMLDivElement>(null),
    enhance: useRef<HTMLDivElement>(null),
  }
  const close = useCallback(() => setSheet(null), [])
  useVisualViewport(rootRef)
  useEscape(sheet !== null, close)
  useSheetFocus(sheet, panels)

  const open = (s: Sheet) => setSheet((cur) => (cur === s ? null : s))
  const inert = sheet !== null ? { inert: true } : {}

  return (
    <div ref={rootRef} className={`phone v-${theme} v-touch workspace`}>
      <div className="phone-app" {...inert}>
        <AppBar sheet={sheet} onChannels={() => open('channels')} onMembers={() => open('members')} />
        <div className="phone-notices conv-notices">{notices}</div>
        <VoiceStrip />
        <main className="phone-main">
          <CameraGrid />
          <ScreenViewer />
          <ChatPanel touch />
        </main>
        {diagnostics}
        <Dock enhanceOpen={sheet === 'enhance'} onEnhance={() => open('enhance')} />
      </div>

      <FileDropOverlay rootRef={rootRef} enabled={sheet === null} />
      {sheet ? <button className="v-scrim phone-scrim" type="button" tabIndex={-1} aria-label="Close" onClick={close} /> : null}

      <Panel kind="channels" open={sheet === 'channels'} title="Channels" panelRef={panels.channels} onClose={close}>
        <div className="phone-panel__body">
          <ChannelTree onNavigate={close} />
        </div>
        <PhoneCommands />
      </Panel>
      <Panel kind="members" open={sheet === 'members'} title="In this channel" panelRef={panels.members} onClose={close}>
        <div className="phone-panel__body">
          <MemberList />
        </div>
      </Panel>
      <Panel kind="enhance" open={sheet === 'enhance'} title="Auto-enhance" panelRef={panels.enhance} onClose={close}>
        <EnhanceSwitches />
      </Panel>
    </div>
  )
}

/** A drawer (channels from the left, people from the right) or the bottom sheet (Auto-enhance). */
function Panel({
  kind,
  open,
  title,
  panelRef,
  onClose,
  children,
}: {
  kind: Sheet
  open: boolean
  title: string
  panelRef: RefObject<HTMLDivElement | null>
  onClose: () => void
  children: ReactNode
}) {
  const sheet = kind === 'enhance'
  const base = sheet ? 'v-sheet phone-sheet' : `v-drawer v-drawer--${kind === 'channels' ? 'left' : 'right'} phone-drawer`
  return (
    <div
      ref={panelRef}
      className={`${base} phone-panel${open ? ' is-open' : ''}`}
      id={`phone-${kind}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`phone-${kind}-title`}
      data-phone-panel={kind}
      {...(open ? {} : { inert: true })}
    >
      {sheet ? <div className="v-sheet__grip" aria-hidden="true" /> : null}
      <div className="phone-panel__head">
        <h2 className="phone-panel__title" id={`phone-${kind}-title`}>
          {title}
        </h2>
        <button className="v-btn v-btn--touch" type="button" onClick={onClose}>
          Done
        </button>
      </div>
      {children}
    </div>
  )
}

/**
 * Focus for the panels: into the one that opens (its current row, else its
 * first control other than Done), and back to whatever opened it when it
 * closes.
 */
function useSheetFocus(sheet: Sheet | null, panels: Record<Sheet, RefObject<HTMLDivElement | null>>) {
  const opener = useRef<HTMLElement | null>(null)
  const prev = useRef<Sheet | null>(null)
  useEffect(() => {
    const was = prev.current
    if (sheet === was) return
    prev.current = sheet
    if (sheet) {
      if (!was && document.activeElement instanceof HTMLElement) opener.current = document.activeElement
      const el = panels[sheet].current
      if (!el) return
      // After the frame that lifts `inert` and starts the slide.
      const raf = requestAnimationFrame(() => {
        const target =
          el.querySelector<HTMLElement>('[aria-current="location"], [aria-current="true"], [role="switch"]') ??
          el.querySelector<HTMLElement>('.phone-panel__body :is(button:not([disabled]), [tabindex="0"])') ??
          el.querySelector<HTMLElement>('button')
        target?.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(raf)
    }
    const back = opener.current
    opener.current = null
    if (back?.isConnected) back.focus({ preventScroll: true })
    // panels holds stable refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet])
}

/**
 * Fit the screen to the visual viewport where the on-screen keyboard only
 * shrinks that (Safari): its height and offset go to --phone-vv-h / -top
 * (phone.css), so the composer and the dock stay above the keyboard.
 * Pinch zoom is left alone.
 */
function useVisualViewport(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const vv = window.visualViewport
    const el = ref.current
    if (!vv || !el) return
    const sync = () => {
      const fit = Math.abs(vv.scale - 1) < 0.01 && (vv.height < window.innerHeight - 1 || vv.offsetTop > 0)
      el.classList.toggle('is-vv', fit)
      if (fit) {
        el.style.setProperty('--phone-vv-h', `${vv.height}px`)
        el.style.setProperty('--phone-vv-top', `${vv.offsetTop}px`)
      }
    }
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
    }
  }, [ref])
}

/** The aurora app bar. */
function AppBar({ sheet, onChannels, onMembers }: { sheet: Sheet | null; onChannels: () => void; onMembers: () => void }) {
  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  const channel = useApp((s) => (channelId === null ? undefined : s.channels.get(channelId)))
  const parentName = useApp((s) => {
    const p = channel?.parent
    if (p === undefined || p === null) return null
    const pc = s.channels.get(p)
    return !pc || pc.parent === null ? serverName : pc.name || 'Unnamed'
  })
  const count = useApp((s) => {
    let n = 0
    for (const u of s.users.values()) if (u.channel === channelId) n++
    return n
  })
  const isRoot = !channel || channel.parent === null
  const title = isRoot || !channel?.name ? serverName : channel.name
  const sub = `${parentName ?? 'Server'} · ${count} in channel`

  return (
    <header className="phone-bar">
      <span className="phone-bar__glare" aria-hidden="true" />
      <h1 className="v-sr-only">{title}</h1>
      <button
        className="v-orbbtn phone-bar__orb"
        type="button"
        aria-label="Channels"
        aria-expanded={sheet === 'channels'}
        aria-controls="phone-channels"
        onClick={onChannels}
      >
        <Glyph name="menu" size={20} />
      </button>
      <button className="phone-bar__title" type="button" aria-label={`${title}, ${sub}. Change channel`} onClick={onChannels}>
        <span className="phone-bar__name">
          <span className="phone-bar__name-text">{title}</span>
          <svg width="10" height="10" viewBox="0 0 8 8" aria-hidden="true">
            <path d="M1 2.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </span>
        <span className="phone-bar__sub">{sub}</span>
      </button>
      <button
        className="v-orbbtn phone-bar__orb"
        type="button"
        aria-label="People in this channel"
        aria-expanded={sheet === 'members'}
        aria-controls="phone-members"
        onClick={onMembers}
      >
        <Glyph name="members" size={20} />
      </button>
    </header>
  )
}

/** Who is in your channel, as a row of tiles (you last). */
function VoiceStrip() {
  const me = useApp((s) => s.session)
  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const here = useApp((s) => [...s.users.values()].filter((u) => u.channel === channelId).sort(compareUsers), shallowArray)
  const ordered = [...here.filter((u) => u.session !== me), ...here.filter((u) => u.session === me)]
  if (!ordered.length) return null
  return (
    <section className="phone-strip" aria-label="In voice">
      {ordered.map((u) => (
        <StripTile key={u.session} user={u} own={u.session === me} />
      ))}
    </section>
  )
}

/** One tile: tap picks the member (as a click in the member list does); press and hold, or the menu key, opens their menu. */
const StripTile = memo(function StripTile({ user, own }: { user: User; own: boolean }) {
  const engine = useEngine()
  const speaking = useTalking(user.session) !== null
  const selected = useUi((s) => s.selectedUser === user.session)
  const deaf = user.deaf || user.selfDeaf
  // Self-deafen alone does not stop someone talking.
  const quiet = user.deaf || user.mute || user.selfMute || user.suppress
  const silenced = quiet || user.selfDeaf
  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showContextMenu(p, () => userMenu(engine, user.session, { x: p.clientX, y: p.clientY }))
  const longPress = useLongPress(menu)
  return (
    <button
      className={`phone-tile${selected ? ' is-selected' : ''}`}
      type="button"
      data-strip-session={user.session}
      aria-pressed={selected}
      aria-label={`${user.name}${own ? ' (you)' : ''}: ${memberStatus(user, speaking, false)}${user.bridged ? ' · classic Mumble client, not end-to-end encrypted' : ''}`}
      title={user.comment || user.name}
      onClick={() => selectUser(user.session)}
      onContextMenu={(e) => menu(e)}
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          const r = e.currentTarget.getBoundingClientRect()
          menu({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => e.preventDefault() })
        }
      }}
      {...longPress}
    >
      <span className="phone-tile__box">
        <Avatar name={user.name} session={user.session} avatarHash={user.avatarHash} speaking={speaking && !quiet} live={Boolean(user.screenShare)} size="large" />
        {silenced ? (
          <span className="phone-tile__muted" aria-hidden="true">
            <Glyph name={deaf ? 'headphones-off' : 'mic-off'} size={12} />
          </span>
        ) : null}
        {user.bridged ? (
          <span className="phone-tile__classic" data-classic-badge={user.session} title={CLASSIC_TOOLTIP} aria-hidden="true">
            <Icon name="unlock" size={11} />
          </span>
        ) : null}
      </span>
      <span className="phone-tile__name">{own ? 'You' : user.name}</span>
    </button>
  )
})

/** The voice dock: the segmented start-menu bar. */
function Dock({ enhanceOpen, onEnhance }: { enhanceOpen: boolean; onEnhance: () => void }) {
  const engine = useEngine()
  const self = useApp(selfUser)
  const allowRecording = useApp((s) => s.config?.allowRecording ?? false)
  if (!self) return null
  const muted = self.selfMute
  const deaf = self.selfDeaf
  return (
    <nav className="phone-dock user-tile" aria-label="Your voice">
      <SegmentedDock label="Voice controls">
        <DockItem
          icon={<Glyph name={muted ? 'mic-off' : 'mic'} size={20} />}
          label={muted ? 'Unmute' : 'Mute'}
          pressed={muted}
          aria-label="Mute"
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
          onClick={() => engine.setTransmit(toggleMute(self))}
        />
        <DockItem
          icon={<Glyph name={deaf ? 'headphones-off' : 'headphones'} size={20} />}
          label={deaf ? 'Undeafen' : 'Deafen'}
          pressed={deaf}
          aria-label="Deafen"
          title={deaf ? 'Undeafen (D)' : 'Deafen (D)'}
          onClick={() => engine.setTransmit(toggleDeaf(self))}
        />
        <DockItem
          icon={<Glyph name="enhance" size={20} />}
          label="Enhance"
          aria-label="Auto-enhance"
          aria-haspopup="dialog"
          aria-expanded={enhanceOpen}
          aria-controls="phone-enhance"
          title="Auto-enhance: automatic noise removal and levels"
          onClick={onEnhance}
        />
        {allowRecording || self.recording ? (
          <DockItem
            icon={<Glyph name="rec" size={20} />}
            label="REC"
            pressed={self.recording}
            aria-label="Recording"
            className="phone-dock__rec"
            title={self.recording ? 'Stop recording. Everyone sees that you are recording.' : 'Record: everyone sees a REC flag next to your name'}
            onClick={() => void setRecording(engine, !self.recording)}
          />
        ) : null}
        <CameraControls dock />
        <ShareControls self={self} dock />
        <DockItem icon={<Glyph name="power" size={20} />} label="Leave" tone="amber" aria-label="Disconnect" title="Disconnect" onClick={() => leave(engine)} />
      </SegmentedDock>
    </nav>
  )
}

/** The Auto-enhance sheet: the Input and Output switches (the footer menu's checkboxes on a desktop). */
function EnhanceSwitches() {
  const audioAuto = useSetting('audioAuto')
  const outputAuto = useSetting('outputAuto')
  return (
    <div className="phone-panel__body">
      <p className="phone-sheet__lead">Let Mumble Neo tune your audio automatically.</p>
      <Switch label="Input" hint="Your microphone" checked={audioAuto} onChange={(on) => setSetting(AUTO_ENHANCE_KEY.input, on)} />
      <Switch label="Output" hint="What you hear" checked={outputAuto} onChange={(on) => setSetting(AUTO_ENHANCE_KEY.output, on)} />
    </div>
  )
}

function Switch({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <button className="phone-row" type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}>
      <span className={`phone-chk${checked ? ' is-on' : ''}`} aria-hidden="true">
        {checked ? <CheckMark /> : null}
      </span>
      <span className="phone-row__text">
        <span className="phone-row__label">{label}</span>
        <span className="phone-row__hint">{hint}</span>
      </span>
    </button>
  )
}

/** The desktop command bar's Server and Whisper menus, Settings and (admins) Server status, at the foot of the channels drawer. */
function PhoneCommands() {
  const engine = useEngine()
  const serverMenu = useServerMenu()
  const whisper = useWhisperMenu()
  const showStatus = useServerStatusButton()
  return (
    <div className={`phone-commands${showStatus ? ' phone-commands--status' : ''}`} role="group" aria-label="Commands">
      <Menu
        label="Server"
        items={serverMenu}
        placement="up"
        className="phone-menu"
        anchorClassName="phone-commands__anchor"
        trigger={(p) => (
          <button
            className="v-btn v-btn--touch phone-commands__btn"
            type="button"
            {...p}
            onClick={(e) => {
              ensurePermissions(engine, ROOT_CHANNEL)
              p.onClick(e)
            }}
          >
            <Glyph name="server" size={18} />
            <span className="phone-commands__lbl">Server</span>
            <Caret />
          </button>
        )}
      />
      <Menu
        label="Whisper"
        items={whisper.items}
        align="end"
        placement="up"
        className="phone-menu"
        anchorClassName="phone-commands__anchor"
        trigger={(p) => (
          <button className="v-btn v-btn--touch phone-commands__btn" type="button" data-whisper-latched={whisper.latched ? whisper.latched.id : undefined} {...p}>
            <Glyph name="whisper" size={18} />
            <span className="phone-commands__lbl">{whisperLabel(whisper.latched)}</span>
            <Caret />
          </button>
        )}
      />
      <button className="v-btn v-btn--touch v-btn--icon phone-commands__gear" type="button" aria-label="Settings" title="Settings" onClick={() => setUi({ view: 'settings' })}>
        <Glyph name="gear" size={20} />
      </button>
      {showStatus ? (
        <button
          className="v-btn v-btn--touch v-btn--icon phone-commands__gear"
          type="button"
          aria-label="Server status"
          title="Server status"
          data-server-status-button=""
          onClick={() => openDialog({ kind: 'serverStatus' })}
        >
          <Glyph name="pulse" size={20} />
        </button>
      ) : null}
    </div>
  )
}
