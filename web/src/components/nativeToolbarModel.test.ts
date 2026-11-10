import { createElement, Fragment } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { MenuEntry } from '../vista'
import { actionKey, buildToolbar, nativeEntries, nodeText, type ToolbarInput } from './nativeToolbarModel'

function input(over: Partial<ToolbarInput> = {}): ToolbarInput {
  return {
    title: 'Lobby',
    appearance: 'dark',
    server: [],
    whisper: [],
    whisperLabel: 'Whisper',
    showStatus: false,
    rail: null,
    openSettings: vi.fn(),
    openStatus: vi.fn(),
    ...over,
  }
}

describe('nodeText', () => {
  it('reads the text out of a hint', () => {
    expect(nodeText(undefined)).toBe('')
    expect(nodeText('normal talk')).toBe('normal talk')
    expect(nodeText(createElement(Fragment, null, 'shout', createElement('kbd', null, 'F5')))).toBe('shout F5')
    expect(nodeText(createElement(Fragment, null, 'people', null, false))).toBe('people')
  })
})

describe('nativeEntries', () => {
  it('maps every kind and registers the actionable ones', () => {
    const select = vi.fn()
    const change = vi.fn()
    const entries: MenuEntry[] = [
      { kind: 'note', label: 'Hold a target’s key' },
      { kind: 'radio', label: 'Your channel', hint: 'normal talk', checked: true, onSelect: select },
      { kind: 'separator' },
      { label: 'Disconnect', hint: 'example.org', onSelect: select },
      { label: 'Ban list…', onSelect: select, disabled: true },
      { kind: 'checkbox', label: 'Mute', checked: false, onChange: change },
    ]
    const handlers = new Map<string, () => void>()
    expect(nativeEntries('m', entries, handlers)).toEqual([
      { id: 'e0', kind: 'note', label: 'Hold a target’s key' },
      { id: 'e1', kind: 'radio', label: 'Your channel', hint: 'normal talk', enabled: true, checked: true },
      { id: 'e2', kind: 'separator' },
      { id: 'e3', kind: 'item', label: 'Disconnect', hint: 'example.org', enabled: true },
      { id: 'e4', kind: 'item', label: 'Ban list…', enabled: false },
      { id: 'e5', kind: 'checkbox', label: 'Mute', enabled: true, checked: false },
    ])
    expect([...handlers.keys()]).toEqual(['m/e1', 'm/e3', 'm/e4', 'm/e5'])
    handlers.get('m/e3')!()
    expect(select).toHaveBeenCalledTimes(1)
    // A checkbox pick flips it.
    handlers.get('m/e5')!()
    expect(change).toHaveBeenCalledWith(true)
  })
})

describe('buildToolbar', () => {
  it('has the bar’s items, in its order, with SF Symbols', () => {
    const { model } = buildToolbar(input())
    expect(model.title).toBe('Lobby')
    expect(model.items.map((i) => [i.id, i.kind, i.symbol, i.visible])).toEqual([
      ['channels', 'button', 'sidebar.left', false],
      ['server', 'menu', 'server.rack', true],
      ['whisper', 'menu', 'waveform', true],
      ['settings', 'button', 'gearshape', true],
      ['status', 'button', 'waveform.path.ecg', false],
    ])
  })

  it('shows Server status to an admin, and the channels toggle while the pane is folded', () => {
    const toggle = vi.fn()
    const openStatus = vi.fn()
    const { model, handlers } = buildToolbar(input({ showStatus: true, openStatus, rail: { folded: true, open: true, toggle } }))
    expect(model.items.find((i) => i.id === 'status')).toMatchObject({ visible: true, enabled: true })
    expect(model.items.find((i) => i.id === 'channels')).toMatchObject({ visible: true, enabled: true, active: true })
    handlers.get(actionKey('channels'))!()
    handlers.get(actionKey('status'))!()
    expect(toggle).toHaveBeenCalled()
    expect(openStatus).toHaveBeenCalled()

    const wide = buildToolbar(input({ rail: { folded: false, open: false, toggle } }))
    expect(wide.model.items[0]).toMatchObject({ visible: false, enabled: false, active: false })
    expect(wide.handlers.has('channels')).toBe(false)
    expect(wide.handlers.has('status')).toBe(false)
  })

  it('carries the latched whisper target in the label and the checked radio', () => {
    const latch = vi.fn()
    const { model, handlers } = buildToolbar(
      input({
        whisperLabel: 'Whisper: Alice',
        whisperLatched: true,
        whisper: [
          { kind: 'radio', label: 'Your channel', checked: false, onSelect: vi.fn() },
          { kind: 'radio', label: 'Alice', checked: true, onSelect: latch },
        ],
      }),
    )
    const whisper = model.items.find((i) => i.id === 'whisper')!
    expect(whisper.label).toBe('Whisper: Alice')
    expect(whisper.active).toBe(true)
    expect(buildToolbar(input()).model.items.find((i) => i.id === 'whisper')!.active).toBe(false)
    expect(whisper.entries!.map((e) => e.checked)).toEqual([false, true])
    handlers.get(actionKey('whisper', 'e1'))!()
    expect(latch).toHaveBeenCalled()
  })

  it('runs Settings', () => {
    const openSettings = vi.fn()
    buildToolbar(input({ openSettings })).handlers.get('settings')!()
    expect(openSettings).toHaveBeenCalled()
  })

  it('is plain JSON', () => {
    const { model } = buildToolbar(input({ server: [{ label: 'Disconnect', hint: createElement('b', null, 'x'), onSelect: vi.fn() }] }))
    expect(JSON.parse(JSON.stringify(model))).toEqual(model)
    expect(model.items[1]!.entries![0]!.hint).toBe('x')
  })
})
