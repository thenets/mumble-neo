import { describe, expect, it } from 'vitest'
import { coerce, coerceVoiceTargets, DEFAULT_SETTINGS, migrate, SCHEMA_VERSION } from './schema'
import { coerceLocalVolumes } from './localVolumes'

/** A v2 payload as the old client wrote it (every field, defaults included). */
const V2 = {
  displayName: 'Ana',
  defaultServerId: 'lan-1',
  rememberPassword: true,
  micMode: 'ptt',
  openThresholdDb: -40,
  holdOpenMs: 300,
  releaseAfterMs: 600,
  pttKey: 'ShiftLeft',
  inputDeviceId: 'mic-1',
  outputDeviceId: 'out-1',
  autoGain: false,
  sendKey: 'ctrl-enter',
  notifySound: false,
  highlightMentions: false,
  groupMessages: false,
  textScale: 2,
  reduceMotion: true,
  alwaysShowMembers: true,
}

describe('settings schema v3', () => {
  it('is version 3 and coerces garbage to defaults', () => {
    expect(SCHEMA_VERSION).toBe(3)
    expect(coerce(null)).toEqual(DEFAULT_SETTINGS)
    expect(coerce('nope')).toEqual(DEFAULT_SETTINGS)
    expect(coerce([1, 2])).toEqual(DEFAULT_SETTINGS)
    const bad = coerce({ micMode: 'shout', openThresholdDb: 99, textScale: 2.6, pttKey: '<script>', jitterMinMs: 'x', voiceTargets: 'x' })
    expect(bad.micMode).toBe('vad')
    expect(bad.openThresholdDb).toBe(-6)
    expect(bad.textScale).toBe(3)
    expect(bad.pttKey).toBe('Space')
    expect(bad.jitterMinMs).toBe(40)
    expect(bad.voiceTargets).toEqual([])
  })

  it('defaults to voice activity', () => {
    expect(DEFAULT_SETTINGS.micMode).toBe('vad')
  })

  it('keeps the jitter ceiling above the floor', () => {
    const s = coerce({ jitterMinMs: 200, jitterMaxMs: 60 })
    expect(s.jitterMinMs).toBe(200)
    expect(s.jitterMaxMs).toBe(220)
  })

  it('round-trips a full v3 payload unchanged', () => {
    const v3 = {
      ...DEFAULT_SETTINGS,
      displayName: 'Bo',
      defaultAddress: 'voice.example:8443',
      jitterMinMs: 60,
      jitterMaxMs: 400,
      voiceTargets: [{ id: 1, label: 'Shout', key: 'KeyF', targets: [{ currentChannel: true, children: true }] }],
    }
    expect(migrate(3, JSON.parse(JSON.stringify(v3)))).toEqual(v3)
  })
})

describe('settings migration v2 -> v3', () => {
  it('keeps every carried-over field', () => {
    const s = migrate(2, V2)
    expect(s).toMatchObject({
      displayName: 'Ana',
      rememberPassword: true,
      micMode: 'ptt',
      openThresholdDb: -40,
      pttKey: 'ShiftLeft',
      inputDeviceId: 'mic-1',
      outputDeviceId: 'out-1',
      autoGain: false,
      sendKey: 'ctrl-enter',
      notifySound: false,
      highlightMentions: false,
      groupMessages: false,
      textScale: 2,
      reduceMotion: true,
      alwaysShowMembers: true,
    })
  })

  it('drops the gateway server id and folds hold-open into the release', () => {
    const s = migrate(2, V2) as unknown as Record<string, unknown>
    expect(s.defaultServerId).toBeUndefined()
    expect(s.holdOpenMs).toBeUndefined()
    expect(s.defaultAddress).toBe('')
    expect(s.releaseAfterMs).toBe(900)
  })

  it("treats v2's untouched hold/release pair as never chosen", () => {
    expect(migrate(2, { ...V2, holdOpenMs: 200, releaseAfterMs: 500 }).releaseAfterMs).toBe(DEFAULT_SETTINGS.releaseAfterMs)
  })

  it('fills new fields with defaults', () => {
    const s = migrate(2, V2)
    expect(s.jitterMinMs).toBe(DEFAULT_SETTINGS.jitterMinMs)
    expect(s.jitterMaxMs).toBe(DEFAULT_SETTINGS.jitterMaxMs)
    expect(s.voiceTargets).toEqual([])
  })

  it('still carries v1 forward, fixing its shut-gate threshold', () => {
    expect(migrate(1, { ...V2, openThresholdDb: -32 }).openThresholdDb).toBe(-45)
    expect(migrate(1, { ...V2, openThresholdDb: -38 }).openThresholdDb).toBe(-38)
  })

  it('discards unknown versions wholesale', () => {
    expect(migrate(7, V2)).toEqual(DEFAULT_SETTINGS)
    expect(migrate(undefined, V2)).toEqual(DEFAULT_SETTINGS)
  })
})

describe('voice-target bindings', () => {
  it('keeps valid bindings, drops invalid ids, duplicates and empty targets', () => {
    const fp = 'ab'.repeat(32)
    const out = coerceVoiceTargets([
      { id: 2, label: 'Team', key: 'KeyV', targets: [{ fingerprints: [fp, 'NOT-HEX'] }, { nothing: true }] },
      { id: 2, label: 'dup', key: 'KeyB', targets: [] },
      { id: 31, label: 'too big', key: 'KeyC', targets: [] },
      { id: 1, key: 'bad key!', targets: [{ channel: 4, group: 'admin', links: true }] },
    ])
    expect(out).toEqual([
      { id: 1, label: 'Target 1', key: '', targets: [{ channel: 4, group: 'admin', links: true }] },
      { id: 2, label: 'Team', key: 'KeyV', targets: [{ fingerprints: [fp] }] },
    ])
  })
})

describe('local volumes', () => {
  it('keeps only non-default entries keyed by a hex fingerprint, clamped', () => {
    const fp = 'cd'.repeat(32)
    expect(
      coerceLocalVolumes({ [fp]: { volume: 5, muted: false }, ['ef'.repeat(32)]: { volume: 1, muted: false }, nothex: { volume: 0.5 } }),
    ).toEqual({ [fp]: { volume: 2, muted: false } })
  })
})
