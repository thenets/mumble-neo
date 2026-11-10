// The command bar as data for the desktop app's native toolbar
// (desktop/nativeChrome.ts): the same menus the bar draws (CommandBar.tsx
// useServerMenu, useWhisperMenu, useServerStatusButton), turned into the JSON
// model native draws, plus the handlers that run when native sends a pick
// back. Pure, so the two cannot drift: NativeToolbar.tsx feeds it the very
// entries the web bar would show.

import { isValidElement, type ReactNode } from 'react'
import type { NativeMenuEntry, NativeToolbarItem, NativeToolbarModel } from '../desktop/nativeChrome'
import type { MenuEntry } from '../vista'

/** The channels toggle, while the channel pane is folded into a drawer. */
export interface RailControl {
  folded: boolean
  open: boolean
  toggle: () => void
}

export interface ToolbarInput {
  title: string
  appearance: 'light' | 'dark'
  server: readonly MenuEntry[]
  whisper: readonly MenuEntry[]
  /** The Whisper item's label: "Whisper", or the latched target (CommandBar.tsx whisperLabel). */
  whisperLabel: string
  /** A target is latched: native shows the label beside the symbol. */
  whisperLatched?: boolean
  showStatus: boolean
  /** Null where there is no channel pane to fold (the phone layout, Settings). */
  rail: RailControl | null
  openSettings: () => void
  openStatus: () => void
}

/** The model without its revision, and what to run for each pick: `item` for a button, `item/entry` for an entry. */
export interface ToolbarBuild {
  model: Omit<NativeToolbarModel, 'rev'>
  handlers: Map<string, () => void>
}

/** The plain text of a menu hint (which may be markup: "shout <kbd>F5</kbd>" reads "shout F5"). */
export function nodeText(n: ReactNode): string {
  if (n === null || n === undefined || typeof n === 'boolean') return ''
  if (typeof n === 'string' || typeof n === 'number') return String(n).trim()
  if (Array.isArray(n)) return n.map(nodeText).filter(Boolean).join(' ')
  if (isValidElement(n)) return nodeText((n.props as { children?: ReactNode }).children)
  return ''
}

/** A menu's entries as native entries (ids e0, e1, …), registering each actionable one's handler under `item/id`. */
export function nativeEntries(item: string, entries: readonly MenuEntry[], handlers: Map<string, () => void>, prefix = 'e'): NativeMenuEntry[] {
  return entries.map((e, i): NativeMenuEntry => {
    const id = `${prefix}${i}`
    if (e.kind === 'separator') return { id, kind: 'separator' }
    if (e.kind === 'note') return { id, kind: 'note', label: e.label }
    const hint = nodeText(e.hint)
    const base = { id, label: e.label, ...(hint ? { hint } : {}), enabled: !e.disabled }
    if (e.kind === 'checkbox') {
      const { checked, onChange } = e
      handlers.set(`${item}/${id}`, () => onChange(!checked))
      return { ...base, kind: 'checkbox', checked }
    }
    handlers.set(`${item}/${id}`, e.onSelect)
    if (e.kind === 'radio') return { ...base, kind: 'radio', checked: e.checked }
    return { ...base, kind: 'item' }
  })
}

export function buildToolbar(input: ToolbarInput): ToolbarBuild {
  const handlers = new Map<string, () => void>()
  const items: NativeToolbarItem[] = []
  const rail = input.rail
  items.push({
    id: 'channels',
    label: 'Channels',
    symbol: 'sidebar.left',
    kind: 'button',
    visible: rail?.folded === true,
    enabled: rail?.folded === true,
    active: rail?.folded === true && rail.open,
  })
  if (rail?.folded) handlers.set('channels', rail.toggle)
  items.push({ id: 'server', label: 'Server', symbol: 'server.rack', kind: 'menu', visible: true, enabled: true, entries: nativeEntries('server', input.server, handlers) })
  items.push({
    id: 'whisper',
    label: input.whisperLabel,
    symbol: 'waveform',
    kind: 'menu',
    visible: true,
    enabled: true,
    active: input.whisperLatched === true,
    entries: nativeEntries('whisper', input.whisper, handlers),
  })
  items.push({ id: 'settings', label: 'Settings', symbol: 'gearshape', kind: 'button', visible: true, enabled: true })
  handlers.set('settings', input.openSettings)
  items.push({ id: 'status', label: 'Server status', symbol: 'waveform.path.ecg', kind: 'button', visible: input.showStatus, enabled: input.showStatus })
  if (input.showStatus) handlers.set('status', input.openStatus)
  return { model: { title: input.title, appearance: input.appearance, items }, handlers }
}

/** The handler key for a pick. */
export const actionKey = (item: string, entry?: string): string => (entry === undefined ? item : `${item}/${entry}`)
