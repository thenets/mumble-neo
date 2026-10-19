// Wave 2 (agent 10: UI core) owns this file; agent 11 (UI admin) consumes it.
//
// The one open context menu. components/ContextMenu.tsx renders it.

import { useSyncExternalStore } from 'react'

export type MenuItem =
  | { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }
  | { separator: true }

export interface ContextMenuState {
  x: number
  y: number
  items: MenuItem[]
}

let current: ContextMenuState | null = null
const listeners = new Set<() => void>()

function set(s: ContextMenuState | null) {
  current = s
  for (const f of [...listeners]) f()
}

/** Open a menu at the pointer (or, for keyboard, an element's corner). */
export function showContextMenu(e: { clientX: number; clientY: number }, items: MenuItem[]): void {
  set({ x: e.clientX, y: e.clientY, items })
}

export function hideContextMenu(): void {
  if (current) set(null)
}

function subscribe(f: () => void) {
  listeners.add(f)
  return () => {
    listeners.delete(f)
  }
}

const get = () => current

export function useContextMenu(): ContextMenuState | null {
  return useSyncExternalStore(subscribe, get, get)
}
