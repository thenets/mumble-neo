// The three mic activation modes (the `micMode` setting), named once for
// Settings > Voice (label + long hint) and the voice bar (the Mute caret's
// "Voice activation" group, short hint; the badge while push to talk is on).
// The push-to-talk modes name the configured key: "hold Space".

import { keyLabel } from '../input/hotkeys'
import type { MicMode } from './schema'

export interface MicModeInfo {
  value: MicMode
  label: string
  /** Settings' sentence. */
  hint: string
}

export const MIC_MODES: readonly MicModeInfo[] = [
  { value: 'vad', label: 'Voice activity', hint: 'The mic opens when you start speaking and closes shortly after you stop.' },
  { value: 'ptt', label: 'Push to talk', hint: 'The mic stays closed until you hold the key. Nothing you say reaches the server otherwise.' },
  {
    value: 'ptt-mute',
    label: 'Push to talk and mute',
    hint: 'Like push to talk, but releasing the key mutes you completely: no room tone leaks out between phrases.',
  },
]

/** The mode's name; an unknown value reads as the default. */
export function micModeLabel(mode: MicMode): string {
  return (MIC_MODES.find((m) => m.value === mode) ?? MIC_MODES[0]!).label
}

/** The menu's short hint: "sends when you speak", "hold Space". */
export function micModeShortHint(mode: MicMode, pttKey: string): string {
  return mode === 'vad' ? 'sends when you speak' : `hold ${keyLabel(pttKey)}`
}

/** The voice bar's badge: none for voice activity (the default), else the mode and its key. */
export function micModeBadge(mode: MicMode, pttKey: string): { name: string; hint: string } | null {
  if (mode !== 'ptt' && mode !== 'ptt-mute') return null
  return { name: micModeLabel(mode), hint: micModeShortHint(mode, pttKey) }
}
