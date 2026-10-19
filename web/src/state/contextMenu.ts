// Wave 2 (agent 10: UI core) owns this file; agent 11 (UI admin) consumes it.
//
// The one context menu. Core UI code calls showContextMenu(e, items) from a
// contextmenu event (or a long press); the admin agent's <ContextMenu/>
// (components/ContextMenu.tsx), rendered once by App.tsx, reads
// useContextMenu() and renders the items at (x, y), calling hideContextMenu()
// after a selection, on Escape, or on an outside click.

import { appStore } from './app'
import { createStore, useStore } from './store'

export type MenuItem =
  | { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }
  | { separator: true }

export interface ContextMenuState {
  /** Viewport coordinates (clientX / clientY) to anchor at. */
  x: number
  y: number
  items: MenuItem[]
  /** Distinct per opening (a rebuild of the open menu keeps it). */
  openId: number
}

/** What showContextMenu needs from the triggering event (a React or DOM MouseEvent, or a synthesized point). */
export interface MenuAnchor {
  clientX: number
  clientY: number
  preventDefault?: () => void
  stopPropagation?: () => void
}

export const contextMenuStore = createStore<ContextMenuState | null>(null)

let openSeq = 0
let stopRebuild: (() => void) | null = null

/** Drop leading, trailing and doubled separators left by permission filtering. */
function clean(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = []
  for (const it of items) {
    if ('separator' in it && (out.length === 0 || 'separator' in out[out.length - 1]!)) continue
    out.push(it)
  }
  while (out.length && 'separator' in out[out.length - 1]!) out.pop()
  return out
}

/**
 * Open the menu. Pass a builder rather than items when the items depend on
 * the app state (permissions): the open menu is rebuilt whenever the state
 * changes, so a PermissionQuery answered after it opened enables its items.
 */
export function showContextMenu(e: MenuAnchor, items: MenuItem[] | (() => MenuItem[])): void {
  e.preventDefault?.()
  e.stopPropagation?.()
  stopRebuild?.()
  stopRebuild = null
  const build = typeof items === 'function' ? items : () => items
  const first = clean(build())
  if (first.length === 0) {
    contextMenuStore.set(null)
    return
  }
  const openId = ++openSeq
  contextMenuStore.set({ x: e.clientX, y: e.clientY, items: first, openId })
  if (typeof items !== 'function') return
  let last = appStore.get()
  const off = appStore.subscribe(() => {
    const s = appStore.get()
    if (s === last) return
    last = s
    const m = contextMenuStore.get()
    if (!m || m.openId !== openId) return
    const next = clean(build())
    if (next.length === 0) hideContextMenu()
    else contextMenuStore.set({ ...m, items: next })
  })
  stopRebuild = off
}

export function hideContextMenu(): void {
  stopRebuild?.()
  stopRebuild = null
  contextMenuStore.set(null)
}

export function useContextMenu(): ContextMenuState | null {
  return useStore(contextMenuStore, (s) => s)
}
