import { describe, expect, it } from 'vitest'
import { MIC_MODES, micModeBadge, micModeLabel, micModeShortHint } from './micModes'

describe('mic activation modes', () => {
  it('are the three the engine knows, in Settings order', () => {
    expect(MIC_MODES.map((m) => [m.value, m.label])).toEqual([
      ['vad', 'Voice activity'],
      ['ptt', 'Push to talk'],
      ['ptt-mute', 'Push to talk and mute'],
    ])
    for (const m of MIC_MODES) expect(m.hint.length).toBeGreaterThan(20)
  })

  it('hint the configured push-to-talk key by its display name', () => {
    expect(micModeShortHint('vad', 'Space')).toBe('sends when you speak')
    expect(micModeShortHint('ptt', 'Space')).toBe('hold Space')
    expect(micModeShortHint('ptt-mute', 'ControlLeft')).toBe('hold Left Ctrl')
    expect(micModeShortHint('ptt', 'KeyV')).toBe('hold V')
  })

  it('reads an unknown stored value as the default', () => {
    expect(micModeLabel('cont' as never)).toBe('Voice activity')
  })
})

describe('the voice bar badge', () => {
  it('is hidden for voice activity, the default', () => {
    expect(micModeBadge('vad', 'Space')).toBeNull()
  })

  it('names a push-to-talk mode and its key', () => {
    expect(micModeBadge('ptt', 'Space')).toEqual({ name: 'Push to talk', hint: 'hold Space' })
    expect(micModeBadge('ptt-mute', 'F1')).toEqual({ name: 'Push to talk and mute', hint: 'hold F1' })
  })
})
