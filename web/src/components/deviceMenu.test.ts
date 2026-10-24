import { describe, expect, it, vi } from 'vitest'
import { deviceChoices } from '../audio/devices'
import type { MenuEntry } from '../vista'
import { deviceMenuEntries, NO_OUTPUT_CHOICE, type DeviceMenuModel } from './DeviceMenu'

const dev = (kind: MediaDeviceKind, deviceId: string, label = '') => ({ kind, deviceId, label })

describe('deviceChoices', () => {
  it('puts Default first and drops the browser default alias and other kinds', () => {
    const list = [dev('audioinput', 'default', 'Default - Built-in'), dev('audioinput', 'a', 'USB mic'), dev('audiooutput', 'o', 'Speakers'), dev('videoinput', 'v', 'Cam')]
    expect(deviceChoices(list, 'audioinput')).toEqual([
      { value: '', label: 'Default' },
      { value: 'a', label: 'USB mic' },
    ])
    expect(deviceChoices(list, 'audiooutput')).toEqual([
      { value: '', label: 'Default' },
      { value: 'o', label: 'Speakers' },
    ])
  })

  it('numbers unlabelled devices (no mic permission yet)', () => {
    expect(deviceChoices([dev('audioinput', 'a'), dev('audioinput', 'b')], 'audioinput').map((c) => c.label)).toEqual(['Default', 'Microphone 1', 'Microphone 2'])
    expect(deviceChoices([dev('audiooutput', 'o')], 'audiooutput').map((c) => c.label)).toEqual(['Default', 'Output 1'])
  })

  it('ignores devices with no id (hidden before permission)', () => {
    expect(deviceChoices([dev('audioinput', '')], 'audioinput')).toEqual([{ value: '', label: 'Default' }])
  })
})

const choices = [
  { value: '', label: 'Default' },
  { value: 'a', label: 'USB mic' },
  { value: 'b', label: 'Headset' },
]

const model = (over: Partial<DeviceMenuModel> = {}): DeviceMenuModel => ({
  title: 'Microphone',
  choices,
  current: 'b',
  canChoose: true,
  onChoose: () => {},
  onSettings: () => {},
  ...over,
})

/** A compact picture of the entries: "# heading", "(*) radio", "( ) radio", "-", "item", "~ note". */
const shape = (es: MenuEntry[]) =>
  es.map((e) =>
    e.kind === 'separator'
      ? '-'
      : e.kind === 'note'
        ? `~ ${e.label}`
        : e.kind === 'radio'
          ? `${e.checked ? '(*)' : '( )'} ${e.label}`
          : e.kind === 'checkbox'
            ? `[${e.checked ? 'x' : ' '}] ${e.label}`
            : e.label,
  )

describe('deviceMenuEntries', () => {
  it('lists the heading, the choices with the current one checked, then Sound settings', () => {
    expect(shape(deviceMenuEntries(model()))).toEqual(['~ Microphone', '( ) Default', '( ) USB mic', '(*) Headset', '-', 'Sound settings…'])
  })

  it('checks Default when the remembered device is gone', () => {
    expect(shape(deviceMenuEntries(model({ current: 'gone' })))).toContain('(*) Default')
  })

  it('chooses through onChoose and opens settings through onSettings', () => {
    const onChoose = vi.fn()
    const onSettings = vi.fn()
    const es = deviceMenuEntries(model({ onChoose, onSettings }))
    const usb = es.find((e) => e.kind === 'radio' && e.label === 'USB mic')
    const def = es.find((e) => e.kind === 'radio' && e.label === 'Default')
    const settings = es.find((e) => e.kind !== 'separator' && e.label === 'Sound settings…')
    if (usb?.kind === 'radio') usb.onSelect()
    if (def?.kind === 'radio') def.onSelect()
    if (settings && settings.kind !== 'separator' && settings.kind !== 'note' && settings.kind !== 'checkbox') settings.onSelect()
    expect(onChoose.mock.calls).toEqual([['a'], ['']])
    expect(onSettings).toHaveBeenCalledOnce()
  })

  it('offers only Default, and says why, where speakers cannot be chosen', () => {
    expect(shape(deviceMenuEntries(model({ title: 'Speakers', canChoose: false })))).toEqual([
      '~ Speakers',
      '(*) Default',
      `~ ${NO_OUTPUT_CHOICE}`,
      '-',
      'Sound settings…',
    ])
  })
})
