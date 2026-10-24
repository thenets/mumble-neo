// Keyboard models of the Vista menu (Menu.tsx, WAI-ARIA menu button) and
// dropdown (Select.tsx, WAI-ARIA select-only combobox), kept pure so they are
// unit-tested without a DOM (menuModel.test.ts). The components map a key to
// an action here and carry it out.

export interface NavItem {
  label: string
  disabled?: boolean
}

/** Options a page key jumps over in a listbox. */
export const PAGE_STEP = 10

/**
 * The next index from `from` in direction `dir`, wrapping or stopping at the
 * ends, skipping disabled items when asked. `from` -1 starts before the first
 * item (dir 1) or after the last (dir -1). Returns `from` when nothing qualifies.
 */
export function step(items: readonly NavItem[], from: number, dir: 1 | -1, wrap: boolean, skipDisabled: boolean): number {
  const n = items.length
  if (!n) return -1
  let i = from < 0 ? (dir === 1 ? -1 : n) : from
  for (let tries = 0; tries < n; tries++) {
    i += dir
    if (i >= n || i < 0) {
      if (!wrap) return from
      i = i >= n ? 0 : n - 1
    }
    if (!skipDisabled || !items[i]!.disabled) return i
  }
  return from
}

/** The first (dir 1) or last (dir -1) usable item, or -1. */
export function edge(items: readonly NavItem[], dir: 1 | -1, skipDisabled: boolean): number {
  return step(items, -1, dir, false, skipDisabled)
}

/**
 * Type-ahead: the next item after `from` whose label starts with `ch`
 * (case-insensitive), wrapping; `from` itself is checked last. -1 if none.
 */
export function typeahead(items: readonly NavItem[], from: number, ch: string, skipDisabled: boolean): number {
  const c = ch.toLocaleLowerCase()
  const n = items.length
  for (let k = 1; k <= n; k++) {
    const i = (((from < 0 ? -1 : from) + k) % n + n) % n
    const it = items[i]!
    if (skipDisabled && it.disabled) continue
    if (it.label.trim().toLocaleLowerCase().startsWith(c)) return i
  }
  return -1
}

/** A key that types a character (not a shortcut, not a named key). */
export function isPrintable(key: string, mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}): boolean {
  return key.length === 1 && key !== ' ' && !mods.ctrlKey && !mods.metaKey && !mods.altKey
}

/* ═══════════════════════════════════════════════════════════ Menu button ══ */

export type MenuTriggerAction = { kind: 'open'; focus: 'first' | 'last' } | null

/** Keys on the closed menu button (Enter and Space also click it, opening on 'first'). */
export function menuTriggerKey(key: string): MenuTriggerAction {
  if (key === 'ArrowDown') return { kind: 'open', focus: 'first' }
  if (key === 'ArrowUp') return { kind: 'open', focus: 'last' }
  return null
}

export type MenuAction =
  | { kind: 'focus'; index: number }
  | { kind: 'activate'; index: number }
  /** restoreFocus: put focus back on the menu button (Escape); Tab lets it move on. */
  | { kind: 'close'; restoreFocus: boolean }
  | null

/**
 * Keys inside an open menu. Focus wraps; disabled items stay focusable (so
 * they can be discovered) but are not activated.
 */
export function menuKey(key: string, current: number, items: readonly NavItem[], mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}): MenuAction {
  switch (key) {
    case 'ArrowDown':
      return { kind: 'focus', index: step(items, current, 1, true, false) }
    case 'ArrowUp':
      return { kind: 'focus', index: step(items, current, -1, true, false) }
    case 'Home':
    case 'PageUp':
      return { kind: 'focus', index: edge(items, 1, false) }
    case 'End':
    case 'PageDown':
      return { kind: 'focus', index: edge(items, -1, false) }
    case 'Enter':
    case ' ':
      return current >= 0 && current < items.length && !items[current]!.disabled ? { kind: 'activate', index: current } : null
    case 'Escape':
      return { kind: 'close', restoreFocus: true }
    case 'Tab':
      return { kind: 'close', restoreFocus: false }
  }
  if (isPrintable(key, mods)) {
    const i = typeahead(items, current, key, false)
    return i >= 0 ? { kind: 'focus', index: i } : null
  }
  return null
}

/* ═══════════════════════════════════════════════ Select-only combobox ══ */

export type ComboAction =
  | { kind: 'open'; active: number }
  | { kind: 'move'; active: number }
  /** Choose `index` and close. keepDefault: let the key's default run (Tab moves focus on). */
  | { kind: 'commit'; index: number; keepDefault: boolean }
  | { kind: 'close' }
  | null

export interface ComboKeyState {
  open: boolean
  /** The highlighted option while open, else the selected one (-1: none). */
  active: number
  items: readonly NavItem[]
}

/**
 * Keys on the dropdown's button, open or closed (focus never leaves it; the
 * highlighted option is its aria-activedescendant). Disabled options are
 * skipped and never chosen; the highlight stops at the ends, as a native
 * select's does.
 */
export function comboKey(
  key: string,
  { open, active, items }: ComboKeyState,
  mods: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): ComboAction {
  const firstUsable = edge(items, 1, true)
  const lastUsable = edge(items, -1, true)
  const here = active >= 0 && active < items.length && !items[active]!.disabled ? active : -1
  if (!open) {
    switch (key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Enter':
      case ' ':
        return { kind: 'open', active: here >= 0 ? here : firstUsable }
      case 'Home':
        return { kind: 'open', active: firstUsable }
      case 'End':
        return { kind: 'open', active: lastUsable }
    }
    if (isPrintable(key, mods)) {
      const i = typeahead(items, active, key, true)
      return { kind: 'open', active: i >= 0 ? i : here >= 0 ? here : firstUsable }
    }
    return null
  }
  switch (key) {
    case 'ArrowDown':
      if (mods.altKey) return null
      return { kind: 'move', active: here < 0 ? firstUsable : step(items, here, 1, false, true) }
    case 'ArrowUp':
      if (mods.altKey) return here >= 0 ? { kind: 'commit', index: here, keepDefault: false } : { kind: 'close' }
      return { kind: 'move', active: here < 0 ? lastUsable : step(items, here, -1, false, true) }
    case 'Home':
      return { kind: 'move', active: firstUsable }
    case 'End':
      return { kind: 'move', active: lastUsable }
    case 'PageDown':
    case 'PageUp': {
      const dir = key === 'PageDown' ? 1 : -1
      let i = here < 0 ? (dir === 1 ? firstUsable : lastUsable) : here
      for (let k = 0; k < PAGE_STEP; k++) i = step(items, i, dir, false, true)
      return { kind: 'move', active: i }
    }
    case 'Enter':
    case ' ':
      return here >= 0 ? { kind: 'commit', index: here, keepDefault: false } : { kind: 'close' }
    case 'Tab':
      return here >= 0 ? { kind: 'commit', index: here, keepDefault: true } : { kind: 'close' }
    case 'Escape':
      return { kind: 'close' }
  }
  if (isPrintable(key, mods)) {
    const i = typeahead(items, here, key, true)
    return i >= 0 ? { kind: 'move', active: i } : null
  }
  return null
}
