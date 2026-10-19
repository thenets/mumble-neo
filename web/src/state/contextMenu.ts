// Wave 2 (agent 10: UI core) owns this file; agent 11 (UI admin) consumes it.
//
// The one context menu. Core UI code calls showContextMenu(e, items) from a
// contextmenu event (or a long press); the admin agent's <ContextMenu/>
// (components/ContextMenu.tsx), rendered once by App.tsx, reads
// useContextMenu() and renders the items at (x, y), calling hideContextMenu()
// after a selection, on Escape, or on an outside click.

import { createStore, useStore } from './store'

export type MenuItem =
  | { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }
  | { separator: true }

export interface ContextMenuState {
  /** Viewport coordinates (clientX / clientY) to anchor at. */
  x: number
  y: number
  items: MenuItem[]
}

/** What showContextMenu needs from the triggering event (a React or DOM MouseEvent, or a synthesized point). */
export interface MenuAnchor {
  clientX: number
  clientY: number
  preventDefault?: () => void
  stopPropagation?: () => void
}

export const contextMenuStore = createStore<ContextMenuState | null>(null)

export function showContextMenu(e: MenuAnchor, items: MenuItem[]): void {
  e.preventDefault?.()
  e.stopPropagation?.()
  // Drop leading, trailing and doubled separators left by permission filtering.
  const clean: MenuItem[] = []
  for (const it of items) {
    if ('separator' in it && (clean.length === 0 || 'separator' in clean[clean.length - 1]!)) continue
    clean.push(it)
  }
  while (clean.length && 'separator' in clean[clean.length - 1]!) clean.pop()
  if (clean.length === 0) return
  contextMenuStore.set({ x: e.clientX, y: e.clientY, items: clean })
}

export function hideContextMenu(): void {
  contextMenuStore.set(null)
}

export function useContextMenu(): ContextMenuState | null {
  return useStore(contextMenuStore, (s) => s)
}
