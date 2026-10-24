import { describe, expect, it } from 'vitest'
import { comboKey, edge, isPrintable, menuKey, menuTriggerKey, step, typeahead, type NavItem } from './menuModel'

const items: NavItem[] = [{ label: 'Input' }, { label: 'Output' }, { label: 'Off', disabled: true }, { label: 'Settings' }]

describe('step / edge / typeahead', () => {
  it('wraps or stops at the ends', () => {
    expect(step(items, 3, 1, true, false)).toBe(0)
    expect(step(items, 0, -1, true, false)).toBe(3)
    expect(step(items, 3, 1, false, false)).toBe(3)
    expect(step(items, -1, 1, false, false)).toBe(0)
    expect(step(items, -1, -1, false, false)).toBe(3)
    expect(step([], 0, 1, true, false)).toBe(-1)
  })

  it('skips disabled items only when asked', () => {
    expect(step(items, 1, 1, false, false)).toBe(2)
    expect(step(items, 1, 1, false, true)).toBe(3)
    expect(step(items, 3, -1, false, true)).toBe(1)
    expect(edge([{ label: 'a', disabled: true }, { label: 'b' }], 1, true)).toBe(1)
    expect(step([{ label: 'a', disabled: true }], -1, 1, true, true)).toBe(-1)
  })

  it('finds the next label by its first letter, wrapping and ignoring case', () => {
    expect(typeahead(items, 0, 'o', false)).toBe(1)
    expect(typeahead(items, 1, 'O', false)).toBe(2)
    expect(typeahead(items, 1, 'o', true)).toBe(1) // Off is disabled: wraps back to Output
    expect(typeahead(items, 3, 'i', false)).toBe(0)
    expect(typeahead(items, -1, 's', false)).toBe(3)
    expect(typeahead(items, 0, 'z', false)).toBe(-1)
  })

  it('treats only plain characters as typing', () => {
    expect(isPrintable('a')).toBe(true)
    expect(isPrintable(' ')).toBe(false)
    expect(isPrintable('ArrowDown')).toBe(false)
    expect(isPrintable('a', { ctrlKey: true })).toBe(false)
  })
})

describe('menu button keys', () => {
  it('opens from the button on the first or last item', () => {
    expect(menuTriggerKey('ArrowDown')).toEqual({ kind: 'open', focus: 'first' })
    expect(menuTriggerKey('ArrowUp')).toEqual({ kind: 'open', focus: 'last' })
    expect(menuTriggerKey('Enter')).toBeNull() // the click opens it
  })

  it('moves with wrapping arrows, Home and End, and stops on disabled items', () => {
    expect(menuKey('ArrowDown', 3, items)).toEqual({ kind: 'focus', index: 0 })
    expect(menuKey('ArrowUp', 0, items)).toEqual({ kind: 'focus', index: 3 })
    expect(menuKey('ArrowDown', 1, items)).toEqual({ kind: 'focus', index: 2 })
    expect(menuKey('Home', 2, items)).toEqual({ kind: 'focus', index: 0 })
    expect(menuKey('End', 0, items)).toEqual({ kind: 'focus', index: 3 })
  })

  it('activates with Enter or Space, never a disabled item', () => {
    expect(menuKey('Enter', 1, items)).toEqual({ kind: 'activate', index: 1 })
    expect(menuKey(' ', 0, items)).toEqual({ kind: 'activate', index: 0 })
    expect(menuKey('Enter', 2, items)).toBeNull()
    expect(menuKey('Enter', -1, items)).toBeNull()
  })

  it('closes on Escape (back to the button) and Tab (focus moves on)', () => {
    expect(menuKey('Escape', 1, items)).toEqual({ kind: 'close', restoreFocus: true })
    expect(menuKey('Tab', 1, items)).toEqual({ kind: 'close', restoreFocus: false })
  })

  it('jumps by first letter and ignores other keys', () => {
    expect(menuKey('s', 0, items)).toEqual({ kind: 'focus', index: 3 })
    expect(menuKey('q', 0, items)).toBeNull()
    expect(menuKey('ArrowLeft', 0, items)).toBeNull()
    expect(menuKey('s', 0, items, { ctrlKey: true })).toBeNull()
  })
})

describe('dropdown (select-only combobox) keys', () => {
  const opts: NavItem[] = Array.from({ length: 15 }, (_, i) => ({ label: `Mic ${String.fromCharCode(65 + i)}`, disabled: i === 3 }))

  it('opens on arrows, Enter and Space at the selected option, Home/End at the ends', () => {
    for (const k of ['ArrowDown', 'ArrowUp', 'Enter', ' ']) expect(comboKey(k, { open: false, active: 5, items: opts })).toEqual({ kind: 'open', active: 5 })
    expect(comboKey('ArrowDown', { open: false, active: -1, items: opts })).toEqual({ kind: 'open', active: 0 })
    expect(comboKey('Home', { open: false, active: 5, items: opts })).toEqual({ kind: 'open', active: 0 })
    expect(comboKey('End', { open: false, active: 5, items: opts })).toEqual({ kind: 'open', active: 14 })
    expect(comboKey('Escape', { open: false, active: 5, items: opts })).toBeNull() // bubbles (a dialog may close)
    expect(comboKey('Tab', { open: false, active: 5, items: opts })).toBeNull()
  })

  it('moves the highlight without wrapping and over disabled options', () => {
    expect(comboKey('ArrowDown', { open: true, active: 2, items: opts })).toEqual({ kind: 'move', active: 4 })
    expect(comboKey('ArrowUp', { open: true, active: 4, items: opts })).toEqual({ kind: 'move', active: 2 })
    expect(comboKey('ArrowDown', { open: true, active: 14, items: opts })).toEqual({ kind: 'move', active: 14 })
    expect(comboKey('ArrowUp', { open: true, active: 0, items: opts })).toEqual({ kind: 'move', active: 0 })
    expect(comboKey('PageDown', { open: true, active: 0, items: opts })).toEqual({ kind: 'move', active: 11 })
    expect(comboKey('PageUp', { open: true, active: 14, items: opts })).toEqual({ kind: 'move', active: 4 })
    expect(comboKey('PageUp', { open: true, active: 2, items: opts })).toEqual({ kind: 'move', active: 0 })
  })

  it('chooses with Enter, Space, Alt+Up and Tab (Tab keeps moving focus on); Escape only closes', () => {
    expect(comboKey('Enter', { open: true, active: 6, items: opts })).toEqual({ kind: 'commit', index: 6, keepDefault: false })
    expect(comboKey(' ', { open: true, active: 6, items: opts })).toEqual({ kind: 'commit', index: 6, keepDefault: false })
    expect(comboKey('ArrowUp', { open: true, active: 6, items: opts }, { altKey: true })).toEqual({ kind: 'commit', index: 6, keepDefault: false })
    expect(comboKey('Tab', { open: true, active: 6, items: opts })).toEqual({ kind: 'commit', index: 6, keepDefault: true })
    expect(comboKey('Escape', { open: true, active: 6, items: opts })).toEqual({ kind: 'close' })
    expect(comboKey('Enter', { open: true, active: 3, items: opts })).toEqual({ kind: 'close' }) // disabled: never chosen
  })

  it('type-ahead opens on or moves to the matching option', () => {
    const named: NavItem[] = [{ label: 'Default' }, { label: 'Headset' }, { label: 'Hdmi' }, { label: 'USB mic' }]
    expect(comboKey('h', { open: false, active: 0, items: named })).toEqual({ kind: 'open', active: 1 })
    expect(comboKey('h', { open: true, active: 1, items: named })).toEqual({ kind: 'move', active: 2 })
    expect(comboKey('u', { open: true, active: 1, items: named })).toEqual({ kind: 'move', active: 3 })
    expect(comboKey('x', { open: true, active: 1, items: named })).toBeNull()
  })
})
