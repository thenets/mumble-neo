// The device menus on the voice bar's split buttons: the caret beside Mute
// lists the microphones, the one beside Deafen the speakers. Each is the same
// choice as Settings > Voice > Input device / Playback > Output device (the
// same setting, the same list via deviceChoices), so picking one here applies
// live exactly as it does there. The list is read when the menu opens and
// again whenever a device is plugged in or out. Where the browser cannot
// route output (no setSinkId), the speaker menu offers only Default and says
// why.
//
// The microphone menu also carries the mic activation mode (Settings > Voice
// > Mic activation, the same `micMode` setting, applied live): a "Voice
// activation" group after the devices, one radio item per mode, the
// push-to-talk modes hinting their key.

import { useCallback, useEffect, useState } from 'react'
import { canSelectOutput, deviceChoices, listDevices, onDeviceChange, type DeviceChoice } from '../audio/devices'
import { MIC_MODES, micModeShortHint } from '../settings/micModes'
import type { MicMode } from '../settings/schema'
import { setSetting } from '../settings/store'
import { useSetting } from '../settings/useSettings'
import { Caret, Menu, type MenuEntry } from '../vista'
import { openSettings } from './SettingsPage'

type Kind = 'audioinput' | 'audiooutput'

export interface DeviceMenuModel {
  /** The menu's heading ("Microphone", "Speakers"). */
  title: string
  choices: readonly DeviceChoice[]
  /** The stored device id ('' = default). */
  current: string
  /** False where the browser cannot choose this kind of device. */
  canChoose: boolean
  onChoose: (value: string) => void
  onSettings: () => void
  /** The microphone menu's Voice activation group (absent: no group). */
  micMode?: MicModeModel
}

export interface MicModeModel {
  current: MicMode
  /** The push-to-talk key (a KeyboardEvent code), for the hints. */
  pttKey: string
  onChoose: (mode: MicMode) => void
}

/** The group's heading. */
export const MIC_MODE_HEADING = 'Voice activation'

/** The note shown in the speaker menu where output cannot be routed. */
export const NO_OUTPUT_CHOICE = "This browser can't choose speakers"

/**
 * The menu's entries: the heading, one radio item per choice (a remembered
 * device that is no longer connected checks Default, as Settings shows it),
 * the Voice activation group when there is one, then "Sound settings…".
 */
export function deviceMenuEntries(m: DeviceMenuModel): MenuEntry[] {
  const shown = m.canChoose ? m.choices : m.choices.slice(0, 1)
  const current = m.canChoose && shown.some((c) => c.value === m.current) ? m.current : ''
  return [
    { kind: 'note', label: m.title },
    ...shown.map((c): MenuEntry => ({ kind: 'radio', label: c.label, checked: c.value === current, onSelect: () => m.onChoose(c.value) })),
    ...(m.canChoose ? [] : [{ kind: 'note', label: NO_OUTPUT_CHOICE } as const]),
    ...(m.micMode ? micModeEntries(m.micMode) : []),
    { kind: 'separator' },
    { label: 'Sound settings…', onSelect: m.onSettings },
  ]
}

function micModeEntries(mm: MicModeModel): MenuEntry[] {
  return [
    { kind: 'separator' },
    { kind: 'note', label: MIC_MODE_HEADING },
    ...MIC_MODES.map(
      (x): MenuEntry => ({
        kind: 'radio',
        label: x.label,
        hint: micModeShortHint(x.value, mm.pttKey),
        checked: x.value === mm.current,
        onSelect: () => mm.onChoose(x.value),
      }),
    ),
  ]
}

/** The devices of one kind, read on mount, on refresh() and on every plug/unplug. */
function useDeviceChoices(kind: Kind): [DeviceChoice[], () => void] {
  const [choices, setChoices] = useState<DeviceChoice[]>(() => deviceChoices([], kind))
  const refresh = useCallback(() => {
    listDevices()
      .then((d) => setChoices(deviceChoices(kind === 'audioinput' ? d.inputs : d.outputs, kind)))
      .catch(() => setChoices(deviceChoices([], kind)))
  }, [kind])
  useEffect(() => {
    refresh()
    return onDeviceChange(refresh)
  }, [refresh])
  return [choices, refresh]
}

/** The caret half of the Mute or Deafen split button, with its device menu. */
export function DeviceMenu({ kind }: { kind: Kind }) {
  const input = kind === 'audioinput'
  const key = input ? 'inputDeviceId' : 'outputDeviceId'
  const current = useSetting(key)
  const micMode = useSetting('micMode')
  const pttKey = useSetting('pttKey')
  const [choices, refresh] = useDeviceChoices(kind)
  const items = deviceMenuEntries({
    title: input ? 'Microphone' : 'Speakers',
    choices,
    current,
    canChoose: input || canSelectOutput(),
    onChoose: (v) => setSetting(key, v),
    onSettings: () => openSettings(input ? 'voice' : 'playback'),
    ...(input ? { micMode: { current: micMode, pttKey, onChoose: (v: MicMode) => setSetting('micMode', v) } } : {}),
  })
  return (
    <Menu
      label={input ? 'Microphone' : 'Speakers'}
      placement="up"
      className="conv-devmenu v-menu--scroll"
      anchorClassName="conv-split__anchor"
      items={items}
      trigger={(p) => (
        <button
          className="v-btn conv-split__caret"
          type="button"
          aria-label={input ? 'Microphone options' : 'Speaker options'}
          title={input ? 'Choose microphone' : 'Choose speakers'}
          {...p}
          onClick={(e) => {
            if (!p['aria-expanded']) refresh()
            p.onClick(e)
          }}
          onKeyDown={(e) => {
            if (!p['aria-expanded']) refresh()
            p.onKeyDown(e)
          }}
        >
          <Caret />
        </button>
      )}
    />
  )
}
