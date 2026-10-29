// The conversation window's teal command bar: the channels toggle (only
// while the channel pane is folded), the Server menu (the server's dialogs as
// far as your permissions go, your identity, comment and avatar, Disconnect,
// and in the desktop app Switch server, back to its server picker),
// the Whisper menu and Settings (an admin finds Administration there; sharing
// lives in the voice dock), then, for an admin, Server status (the live
// "task manager" window, ServerStatusDialog). Below 860px the items go icon-only; their names stay for screen readers (.conv-lbl). The phone
// layout puts the same menus (useServerMenu, useWhisperMenu) and Settings at
// the foot of its channels drawer.
//
// Whisper: your voice targets (Settings > voice targets, the existing
// VoiceTargetsEditorDialog) as radio items. Holding a target's key talks to
// it, as always; choosing one here latches it (ui.whisperTarget, applied by
// the hotkey controller) so your normal talk goes there until you choose
// "Your channel" again. "Whisper to <user>" latches a target for the user
// picked in the roster, creating it (named after them, no key) the first time.

import { useEffect, type Ref } from 'react'
import { ROOT_CHANNEL, type SessionId } from '../contracts/domain'
import { desktopBridge } from '../desktop/bridge'
import { keyLabel } from '../input/hotkeys'
import { appStore, useApp } from '../state/app'
import type { MenuItem } from '../state/contextMenu'
import { openDialog } from '../state/dialogs'
import { useEngine } from '../state/engine'
import { leave } from '../state/joinMemory'
import { isAdmin } from '../state/role'
import { setUi, useUi } from '../state/ui'
import { setSetting, settingsStore, type VoiceTargetBinding } from '../settings/store'
import { useSetting } from '../settings/useSettings'
import { Caret, Menu, type MenuEntry } from '../vista'
import { Glyph } from './convIcons'
import { ensurePermissions, serverItems } from './menus'
import { toast } from './Toast'

/** "people", "shout" or both: what a voice target reaches. */
export function targetKind(b: Pick<VoiceTargetBinding, 'targets'>): string {
  const people = b.targets.some((t) => t.fingerprints?.length)
  const channel = b.targets.some((t) => t.channel !== undefined || t.currentChannel)
  return people && channel ? 'people + shout' : channel ? 'shout' : 'people'
}

/**
 * The voice target that whispers to exactly this fingerprint: an existing
 * one, or a new binding (first free id, named after them, no key). Returns
 * the bindings to store (unchanged when it existed) and the id, or null when
 * all 30 ids are taken.
 */
export function whisperBinding(
  bindings: readonly VoiceTargetBinding[],
  fingerprint: string,
  name: string,
): { bindings: VoiceTargetBinding[]; id: number } | null {
  const found = bindings.find(
    (b) => b.targets.length === 1 && b.targets[0]!.channel === undefined && !b.targets[0]!.currentChannel && b.targets[0]!.fingerprints?.length === 1 && b.targets[0]!.fingerprints[0] === fingerprint,
  )
  if (found) return { bindings: [...bindings], id: found.id }
  const used = new Set(bindings.map((b) => b.id))
  let id = 1
  while (used.has(id) && id <= 30) id++
  if (id > 30) return null
  return { bindings: [...bindings, { id, label: name, key: '', targets: [{ fingerprints: [fingerprint] }] }], id }
}

function whisperTo(session: SessionId): void {
  const u = appStore.get().users.get(session)
  if (!u?.fingerprint) return
  const r = whisperBinding(settingsStore.get().voiceTargets, u.fingerprint, u.name)
  if (!r) {
    toast('All 30 voice targets are in use. Remove one in Edit voice targets… first.', { kind: 'error' })
    return
  }
  if (r.bindings.length !== settingsStore.get().voiceTargets.length) setSetting('voiceTargets', r.bindings)
  setUi({ whisperTarget: r.id })
}

const toEntries = (items: MenuItem[]): MenuEntry[] =>
  items.map((m) => ('separator' in m ? { kind: 'separator' } : { label: m.label, onSelect: m.onSelect, ...(m.disabled ? { disabled: true } : {}) }))

export function CommandBar({
  railFolded,
  railOpen,
  onToggleRail,
  railToggleRef,
  onRestore,
}: {
  railFolded: boolean
  railOpen: boolean
  onToggleRail: () => void
  railToggleRef: Ref<HTMLButtonElement>
  /** Set while the window is maximized: shows the Restore button at the right end. */
  onRestore?: () => void
}) {
  const engine = useEngine()
  const serverMenu = useServerMenu()
  const { items: whisperMenu, latched } = useWhisperMenu()
  const showStatus = useServerStatusButton()

  return (
    <nav className="v-cmdbar conv-cmdbar" aria-label="Commands">
      {railFolded ? (
        <button
          ref={railToggleRef}
          className="v-cmd conv-cmd"
          type="button"
          aria-label="Open channels"
          aria-expanded={railOpen}
          aria-controls="conv-pane-channels"
          title="Channels"
          onClick={onToggleRail}
        >
          <Glyph name="menu" />
        </button>
      ) : null}
      <Menu
        label="Server"
        items={serverMenu}
        className="conv-menu"
        trigger={(p) => (
          <button
            className="v-cmd conv-cmd"
            type="button"
            title="Server"
            {...p}
            onClick={(e) => {
              ensurePermissions(engine, ROOT_CHANNEL)
              p.onClick(e)
            }}
          >
            {/* Text only, as the design draws it; the icon stands in for
                the name only where the bar goes icon-only. */}
            <span className="conv-cmd__narrow-icon">
              <Glyph name="server" />
            </span>
            <span className="conv-lbl">Server</span>
            <Caret />
          </button>
        )}
      />
      <Menu
        label="Whisper"
        items={whisperMenu}
        className="conv-menu"
        trigger={(p) => (
          <button
            className="v-cmd conv-cmd"
            type="button"
            title={latched ? `Whisper: talking to ${latched.label || `target ${latched.id}`}` : 'Whisper'}
            data-whisper-latched={latched ? latched.id : undefined}
            {...p}
          >
            <Glyph name="whisper" />
            <span className="conv-lbl">{whisperLabel(latched)}</span>
            <Caret />
          </button>
        )}
      />
      <button className="v-cmd conv-cmd" type="button" aria-label="Settings" title="Settings" onClick={() => setUi({ view: 'settings' })}>
        <Glyph name="gear" />
        <span className="conv-lbl" aria-hidden="true">
          Settings
        </span>
      </button>
      {showStatus ? (
        <button
          className="v-cmd conv-cmd"
          type="button"
          aria-label="Server status"
          title="Server status"
          data-server-status-button=""
          onClick={() => openDialog({ kind: 'serverStatus' })}
        >
          <Glyph name="pulse" />
          <span className="conv-lbl" aria-hidden="true">
            Status
          </span>
        </button>
      ) : null}
      <span className="v-cmdbar__spacer" />
      {onRestore ? (
        <button className="v-cmd conv-cmd" type="button" data-window-restore aria-label="Restore window" title="Restore window" onClick={onRestore}>
          <Glyph name="restore" />
        </button>
      ) : null}
    </nav>
  )
}

/**
 * Whether to show the Server status button (admins only: Write in root).
 * Root permissions may not be known yet when the bar mounts, so ask for them
 * once connected rather than waiting for the Server menu to be opened.
 */
export function useServerStatusButton(): boolean {
  const engine = useEngine()
  const connected = useApp((s) => s.status.phase === 'connected' && s.session !== null)
  const rootKnown = useApp((s) => s.permissions.has(ROOT_CHANNEL))
  useEffect(() => {
    if (connected && !rootKnown) ensurePermissions(engine, ROOT_CHANNEL)
  }, [engine, connected, rootKnown])
  return useApp(isAdmin) && connected
}

/** The Server menu: the server's dialogs as far as your permissions go, your identity, comment and avatar, Disconnect (and Switch server in the desktop app). */
export function useServerMenu(): MenuEntry[] {
  const engine = useEngine()
  const address = useUi((s) => s.address)
  const desktop = desktopBridge()
  // Re-render the Server menu when your root permissions arrive.
  useApp((s) => s.permissions.get(ROOT_CHANNEL))
  return [
    ...toEntries(serverItems(engine)),
    { kind: 'separator' },
    { label: 'Identity and linked browsers…', onSelect: () => openDialog({ kind: 'identity' }) },
    { label: 'Encryption details…', onSelect: () => openDialog({ kind: 'encryption' }) },
    { label: 'Edit comment…', onSelect: () => openDialog({ kind: 'comment' }) },
    { label: 'Change avatar…', onSelect: () => openDialog({ kind: 'avatar' }) },
    { kind: 'separator' },
    { label: 'Disconnect', hint: address || location.host, onSelect: () => leave(engine) },
    // Leaves without Disconnect's "stay on the join form": picking this server again joins it again.
    ...(desktop
      ? [
          {
            label: 'Switch server',
            onSelect: () => {
              engine.disconnect()
              desktop.switchServer()
            },
          } satisfies MenuEntry,
        ]
      : []),
  ]
}

/** The Whisper button's text: "Whisper", or the latched target. */
export function whisperLabel(latched: VoiceTargetBinding | undefined): string {
  return latched ? `Whisper: ${latched.label || `target ${latched.id}`}` : 'Whisper'
}

/** The Whisper menu's entries, and the target it has latched (if any). */
export function useWhisperMenu(): { items: MenuEntry[]; latched: VoiceTargetBinding | undefined } {
  const bindings = useSetting('voiceTargets')
  const whisperTarget = useUi((s) => s.whisperTarget)
  const selectedId = useUi((s) => s.selectedUser)
  const selected = useApp((s) => {
    const u = selectedId === null ? undefined : s.users.get(selectedId)
    return u && u.session !== s.session && u.fingerprint ? u : null
  })

  const items: MenuEntry[] = [
    { kind: 'note', label: 'Hold a target’s key to talk only to it' },
    { kind: 'radio', label: 'Your channel', hint: 'normal talk', checked: whisperTarget === 0, closeOnSelect: true, onSelect: () => setUi({ whisperTarget: 0 }) },
    ...bindings.map(
      (b): MenuEntry => ({
        kind: 'radio',
        label: b.label || `Target ${b.id}`,
        hint: (
          <>
            {targetKind(b)}
            {b.key ? <kbd className="conv-kbd">{keyLabel(b.key)}</kbd> : null}
          </>
        ),
        checked: whisperTarget === b.id,
        closeOnSelect: true,
        onSelect: () => setUi({ whisperTarget: b.id }),
      }),
    ),
    { kind: 'separator' },
    ...(selected ? [{ label: `Whisper to ${selected.name}`, hint: 'selected user', onSelect: () => whisperTo(selected.session) } satisfies MenuEntry] : []),
    { label: 'Edit voice targets…', onSelect: () => openDialog({ kind: 'voiceTargets' }) },
  ]
  return { items, latched: whisperTarget !== 0 ? bindings.find((b) => b.id === whisperTarget) : undefined }
}
