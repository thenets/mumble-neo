import { describe, expect, it } from 'vitest'
import {
  coerce,
  coerceAccessTokens,
  coercePluginOrigins,
  coerceVoiceTargets,
  DEFAULT_SETTINGS,
  migrate,
  SCHEMA_VERSION,
  serverKey,
  tokensFor,
  withLegacyPluginOrigins,
  withTokens,
} from './schema'
import { coerceLocalVolumes, localVolumeStore, shareVolumes } from './localVolumes'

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

describe('settings schema v10', () => {
  it('is version 12 and coerces garbage to defaults', () => {
    expect(SCHEMA_VERSION).toBe(13)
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

  it('round-trips a full v4 payload unchanged', () => {
    const v4 = {
      ...DEFAULT_SETTINGS,
      displayName: 'Bo',
      defaultAddress: 'voice.example:8443',
      jitterMinMs: 60,
      jitterMaxMs: 400,
      voiceTargets: [{ id: 1, label: 'Shout', key: 'KeyF', targets: [{ currentChannel: true, children: true }] }],
      pluginOrigins: ['https://game.example', '*'],
    }
    expect(migrate(4, JSON.parse(JSON.stringify(v4)))).toEqual(v4)
  })
})

describe('v4 -> v5: positional audio and access tokens', () => {
  it('a v4 payload (no new fields) takes the defaults', () => {
    const v4 = { ...DEFAULT_SETTINGS, displayName: 'Bo' } as Record<string, unknown>
    delete v4.positionalAudio
    delete v4.accessTokens
    const s = migrate(4, v4)
    expect(s.positionalAudio).toBe('auto')
    expect(s.accessTokens).toEqual({})
    expect(s.displayName).toBe('Bo')
  })

  it('round-trips a full v5 payload unchanged', () => {
    const v5 = { ...DEFAULT_SETTINGS, positionalAudio: 'off' as const, accessTokens: { 'voice.example:8443': ['alpha', 'beta'] } }
    expect(migrate(5, JSON.parse(JSON.stringify(v5)))).toEqual(v5)
  })

  it('coerces the positional mode', () => {
    expect(coerce({ positionalAudio: 'on' }).positionalAudio).toBe('on')
    expect(coerce({ positionalAudio: true }).positionalAudio).toBe('auto')
  })

  it('keeps trimmed, unique, bounded tokens under lowercased keys and drops empty lists', () => {
    expect(coerceAccessTokens('x')).toEqual({})
    expect(coerceAccessTokens([['a', ['b']]])).toEqual({})
    expect(
      coerceAccessTokens({
        'Voice.Example:8443': [' alpha ', 'alpha', '', 5, 'x'.repeat(129), 'beta'],
        'empty:1': [],
        'bad:1': 'alpha',
        '': ['z'],
      }),
    ).toEqual({ 'voice.example:8443': ['alpha', 'beta'] })
    expect(coerceAccessTokens({ a: Array.from({ length: 40 }, (_, i) => `t${i}`) }).a).toHaveLength(32)
  })

  it('looks tokens up by address, the empty address meaning this host', () => {
    expect(serverKey(' Voice.Example:8443 ', 'here:1')).toBe('voice.example:8443')
    expect(serverKey('', 'Here:1')).toBe('here:1')
    const all = withTokens({}, 'Voice.Example:8443', ['a', ' a', 'b'])
    expect(all).toEqual({ 'voice.example:8443': ['a', 'b'] })
    expect(tokensFor({ accessTokens: all }, 'voice.example:8443')).toEqual(['a', 'b'])
    expect(tokensFor({ accessTokens: all }, 'other:1')).toEqual([])
    expect(withTokens(all, 'voice.example:8443', [])).toEqual({})
  })
})

describe('v5 -> v6: automatic audio', () => {
  /** A v5 payload: everything v5 had, with manual tuning the user chose. */
  const v5 = () => {
    const o = { ...DEFAULT_SETTINGS, openThresholdDb: -38, releaseAfterMs: 800, autoGain: false, jitterMinMs: 60 } as Record<string, unknown>
    delete o.audioAuto
    delete o.inputGainDb
    delete o.noiseSuppression
    delete o.echoCancellation
    return o
  }

  it('starts everyone in automatic audio with the new defaults', () => {
    const s = migrate(5, v5())
    expect(s.audioAuto).toBe(true)
    expect(s.inputGainDb).toBe(0)
    expect(s.noiseSuppression).toBe('rnnoise')
    expect(s.echoCancellation).toBe(true)
  })

  it('keeps the old manual values for when automatic audio is switched off', () => {
    const s = migrate(5, v5())
    expect(s).toMatchObject({ openThresholdDb: -38, releaseAfterMs: 800, autoGain: false, jitterMinMs: 60 })
  })

  it('round-trips a full v6 payload unchanged', () => {
    const v6 = { ...DEFAULT_SETTINGS, audioAuto: false, inputGainDb: 9, noiseSuppression: 'browser' as const, echoCancellation: false }
    expect(migrate(6, JSON.parse(JSON.stringify(v6)))).toEqual(v6)
  })

  it('coerces the new keys', () => {
    const bad = coerce({ audioAuto: 'yes', inputGainDb: 99, noiseSuppression: 'magic', echoCancellation: 0 })
    expect(bad.audioAuto).toBe(true)
    expect(bad.inputGainDb).toBe(24)
    expect(bad.noiseSuppression).toBe('rnnoise')
    expect(bad.echoCancellation).toBe(true)
    expect(coerce({ inputGainDb: -40 }).inputGainDb).toBe(-12)
    expect(coerce({ noiseSuppression: 'off' }).noiseSuppression).toBe('off')
    expect(coerce({ noiseSuppression: 'deepfilter' }).noiseSuppression).toBe('deepfilter')
  })
})

describe('plugin origins', () => {
  it('defaults to none and keeps only well-formed origins', () => {
    expect(DEFAULT_SETTINGS.pluginOrigins).toEqual([])
    expect(coerce({}).pluginOrigins).toEqual([])
    expect(coercePluginOrigins('x')).toEqual([])
    expect(
      coercePluginOrigins(['https://a.example', 'https://a.example', 'http://b.test:8080', 'https://c.example/path', 'nope', 3, '*']),
    ).toEqual(['https://a.example', 'http://b.test:8080', '*'])
  })

  it('migrates v3 with no origins', () => {
    const v3 = { ...DEFAULT_SETTINGS } as Record<string, unknown>
    delete v3.pluginOrigins
    expect(migrate(3, v3)).toEqual(DEFAULT_SETTINGS)
  })

  it('takes the legacy localStorage list once', () => {
    const s = { ...DEFAULT_SETTINGS }
    expect(withLegacyPluginOrigins(s, null)).toBe(s)
    expect(withLegacyPluginOrigins(s, 'not json')).toBe(s)
    expect(withLegacyPluginOrigins(s, '["https://g.example", 5]').pluginOrigins).toEqual(['https://g.example'])
    // Settings that already have origins win, merged without duplicates.
    const has = { ...s, pluginOrigins: ['https://g.example'] }
    expect(withLegacyPluginOrigins(has, '["https://g.example","https://h.example"]').pluginOrigins).toEqual([
      'https://g.example',
      'https://h.example',
    ])
  })
})

describe('settings migration v2 -> v4', () => {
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
    expect(s.pluginOrigins).toEqual([])
  })

  it('still carries v1 forward, fixing its shut-gate threshold', () => {
    expect(migrate(1, { ...V2, openThresholdDb: -32 }).openThresholdDb).toBe(-45)
    expect(migrate(1, { ...V2, openThresholdDb: -38 }).openThresholdDb).toBe(-38)
  })

  it('discards unknown versions wholesale', () => {
    expect(migrate(14, V2)).toEqual(DEFAULT_SETTINGS)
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

describe('v5 -> v6: share audio', () => {
  it('defaults share audio off, keeps a stored choice, and rejects non-booleans', () => {
    expect(DEFAULT_SETTINGS.shareAudio).toBe(false)
    const v5 = { ...DEFAULT_SETTINGS } as Record<string, unknown>
    delete v5.shareAudio
    expect(migrate(5, v5)).toEqual(DEFAULT_SETTINGS)
    expect(migrate(6, { ...DEFAULT_SETTINGS, shareAudio: true }).shareAudio).toBe(true)
    expect(coerce({ shareAudio: 'yes' }).shareAudio).toBe(false)
  })
})

describe('v6 -> v7: share mode', () => {
  it('a v6 payload gets the fast mode (30 fps, as every share was) and keeps everything else', () => {
    const v6 = { ...DEFAULT_SETTINGS, shareAudio: true, displayName: 'kept' } as Record<string, unknown>
    delete v6.shareMode
    const s = migrate(6, JSON.parse(JSON.stringify(v6)))
    expect(s.shareMode).toBe('fast')
    expect(s).toEqual({ ...DEFAULT_SETTINGS, shareAudio: true, displayName: 'kept', shareMode: 'fast' })
  })

  it('defaults to fast, keeps a stored choice, and rejects anything else', () => {
    expect(DEFAULT_SETTINGS.shareMode).toBe('fast')
    expect(migrate(7, { ...DEFAULT_SETTINGS, shareMode: 'quality' }).shareMode).toBe('quality')
    expect(coerce({ shareMode: 'ultra' }).shareMode).toBe('fast')
    expect(coerce({ shareMode: 5 }).shareMode).toBe('fast')
  })

  it('older payloads come through v7 with the fast mode too', () => {
    expect(migrate(5, {}).shareMode).toBe('fast')
    expect(migrate(1, {}).shareMode).toBe('fast')
  })

  it('round-trips a full v7 payload unchanged', () => {
    const v7 = { ...DEFAULT_SETTINGS, shareMode: 'quality' as const }
    expect(migrate(7, JSON.parse(JSON.stringify(v7)))).toEqual(v7)
  })
})

describe('v7 -> v8: automatic playback', () => {
  it('a v7 payload gets automatic playback at its default (off since v11) and keeps everything else', () => {
    const v7 = { ...DEFAULT_SETTINGS, shareMode: 'quality', displayName: 'kept' } as Record<string, unknown>
    delete v7.outputAuto
    expect(migrate(7, JSON.parse(JSON.stringify(v7)))).toEqual({ ...DEFAULT_SETTINGS, shareMode: 'quality', displayName: 'kept', outputAuto: false })
  })

  it('keeps a stored choice and rejects anything but a boolean', () => {
    expect(migrate(8, { ...DEFAULT_SETTINGS, outputAuto: false }).outputAuto).toBe(false)
    expect(coerce({ outputAuto: 'no' }).outputAuto).toBe(false)
    expect(migrate(1, {}).outputAuto).toBe(false)
  })
})

describe('v8 -> v9: manual playback processing', () => {
  it('a v8 payload gets noise removal and levelling on, and keeps everything else', () => {
    const v8 = { ...DEFAULT_SETTINGS, outputAuto: false, displayName: 'kept' } as Record<string, unknown>
    delete v8.outputDenoise
    delete v8.outputLevel
    expect(migrate(8, JSON.parse(JSON.stringify(v8)))).toEqual({ ...DEFAULT_SETTINGS, outputAuto: false, displayName: 'kept' })
  })

  it('keeps a stored choice and rejects anything but a boolean', () => {
    expect(migrate(9, { ...DEFAULT_SETTINGS, outputDenoise: false }).outputDenoise).toBe(false)
    expect(coerce({ outputLevel: 'no' }).outputLevel).toBe(true)
  })
})

describe('v9 -> v10: theme', () => {
  it('a v9 payload follows the system theme and keeps everything else', () => {
    const v9 = { ...DEFAULT_SETTINGS, textScale: 2, displayName: 'kept' } as Record<string, unknown>
    delete v9.theme
    expect(migrate(9, JSON.parse(JSON.stringify(v9)))).toEqual({ ...DEFAULT_SETTINGS, textScale: 2, displayName: 'kept' })
    expect(DEFAULT_SETTINGS.theme).toBe('system')
  })

  it('keeps a stored choice and rejects anything else', () => {
    expect(migrate(10, { ...DEFAULT_SETTINGS, theme: 'light' }).theme).toBe('light')
    expect(migrate(10, { ...DEFAULT_SETTINGS, theme: 'dark' }).theme).toBe('dark')
    expect(coerce({ theme: 'sepia' }).theme).toBe('system')
  })
})

describe('share volumes', () => {
  it('are their own map, apart from the voice volumes', () => {
    const fp = 'ab'.repeat(32)
    shareVolumes.set(fp, { volume: 1.5 })
    expect(shareVolumes.get(fp)).toEqual({ volume: 1.5, muted: false })
    expect(localVolumeStore.get()[fp]).toBeUndefined()
    shareVolumes.set(fp, { volume: 1, muted: false })
    expect(shareVolumes.store.get()[fp]).toBeUndefined()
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

describe('v10 -> v11: output volume, new defaults', () => {
  it('defaults: auto-enhance output off, remember password on, output volume 100%', () => {
    expect(DEFAULT_SETTINGS.outputAuto).toBe(false)
    expect(DEFAULT_SETTINGS.rememberPassword).toBe(true)
    expect(DEFAULT_SETTINGS.outputVolume).toBe(100)
  })

  it('keeps what a v10 payload stored, choices and all', () => {
    const v10 = { ...DEFAULT_SETTINGS, outputAuto: true, rememberPassword: false, displayName: 'kept' } as Record<string, unknown>
    delete v10.outputVolume
    expect(migrate(10, JSON.parse(JSON.stringify(v10)))).toEqual({ ...DEFAULT_SETTINGS, outputAuto: true, rememberPassword: false, displayName: 'kept' })
    expect(migrate(10, { ...DEFAULT_SETTINGS, outputAuto: false }).outputAuto).toBe(false)
  })

  it('takes an output volume of 0..200%, whole', () => {
    expect(coerce({ outputVolume: 250 }).outputVolume).toBe(200)
    expect(coerce({ outputVolume: 72.6 }).outputVolume).toBe(73)
    expect(coerce({ outputVolume: 'loud' }).outputVolume).toBe(100)
  })
})

describe('v11 -> v12: the global push-to-talk key', () => {
  it('defaults to none and keeps what a v11 payload stored', () => {
    expect(DEFAULT_SETTINGS.globalPttKey).toBe('')
    const v11 = { ...DEFAULT_SETTINGS, displayName: 'kept' } as Record<string, unknown>
    delete v11.globalPttKey
    expect(migrate(11, v11)).toEqual({ ...DEFAULT_SETTINGS, displayName: 'kept' })
  })

  it('takes only a valid Electron accelerator', () => {
    expect(coerce({ globalPttKey: 'Control+Shift+Space' }).globalPttKey).toBe('Control+Shift+Space')
    expect(coerce({ globalPttKey: 'F13' }).globalPttKey).toBe('F13')
    expect(coerce({ globalPttKey: 'Shift' }).globalPttKey).toBe('')
    expect(coerce({ globalPttKey: 'Control+Control+A' }).globalPttKey).toBe('')
    expect(coerce({ globalPttKey: '<script>' }).globalPttKey).toBe('')
    expect(coerce({ globalPttKey: 7 }).globalPttKey).toBe('')
  })
})

describe('v12 -> v13: the camera settings', () => {
  it('adds them with their defaults and keeps a valid choice', () => {
    const v12 = { ...DEFAULT_SETTINGS } as Record<string, unknown>
    for (const k of ['cameraDeviceId', 'cameraQuality', 'cameraViewQuality', 'cameraAutoShow']) delete v12[k]
    const s = migrate(12, v12)
    expect(s).toMatchObject({ cameraDeviceId: '', cameraQuality: 'auto', cameraViewQuality: 'auto', cameraAutoShow: true })
    expect(coerce({ cameraQuality: 'low', cameraViewQuality: 'bogus', cameraAutoShow: false }).cameraQuality).toBe('low')
    expect(coerce({ cameraViewQuality: 'bogus' }).cameraViewQuality).toBe('auto')
    expect(coerce({ cameraAutoShow: false }).cameraAutoShow).toBe(false)
  })
})
