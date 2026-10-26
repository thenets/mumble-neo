import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG } from '../../contracts/fakeEngine'
import {
  bandwidthOptions,
  formFieldOf,
  formFromConfig,
  isServerConfigDirty,
  serverConfigChanges,
  validateServerConfig,
  welcomeChange,
} from './serverConfigForm'
import { serverErrorField } from './saveServerConfig'

const c = FAKE_CONFIG

describe('server settings form', () => {
  it('shows the config in the mock’s units', () => {
    const f = formFromConfig(c)
    expect(f.serverName).toBe('Fake Neo')
    expect(f.maxUsers).toBe('100')
    expect(f.maxAttachmentMb).toBe('4')
    expect(f.maxAvatarKb).toBe('128')
    expect(f.maxBandwidth).toBe(72000)
    expect(f.screenShareEnabled).toBe(true)
    expect(formFromConfig({ ...c, maxAttachmentBytes: 2.5 * 1024 * 1024 }).maxAttachmentMb).toBe('2.5')
  })

  it('an untouched form is clean and changes nothing', () => {
    const f = formFromConfig(c)
    expect(isServerConfigDirty(c, f)).toBe(false)
    expect(serverConfigChanges(c, f)).toEqual({})
    expect(validateServerConfig(f)).toEqual({})
  })

  it('sends only what changed, converted back to bytes and bits', () => {
    const f = { ...formFromConfig(c), serverName: ' Neo HQ ', maxUsers: '50', maxAttachmentMb: '10', maxAvatarKb: '64', maxBandwidth: 96000, screenShareEnabled: false }
    expect(isServerConfigDirty(c, f)).toBe(true)
    expect(serverConfigChanges(c, f)).toEqual({
      serverName: 'Neo HQ',
      maxUsers: 50,
      maxAttachmentBytes: 10 * 1024 * 1024,
      maxAvatarBytes: 64 * 1024,
      maxBandwidth: 96000,
      screenShareEnabled: false,
    })
  })

  it('a rounded size typed back as shown is no change', () => {
    const odd = { ...c, maxAttachmentBytes: 1_000_000 }
    const f = formFromConfig(odd)
    expect(f.maxAttachmentMb).toBe('0.95')
    expect(serverConfigChanges(odd, f)).toEqual({})
  })

  it('reverting by hand is clean again', () => {
    const f = { ...formFromConfig(c), maxUsers: '7' }
    expect(isServerConfigDirty(c, { ...f, maxUsers: '100' })).toBe(false)
    expect(isServerConfigDirty(c, { ...f, maxUsers: ' 100 ' })).toBe(false)
  })

  it('validates each field with a message, and leaves invalid fields out of the changes', () => {
    const f = { ...formFromConfig(c), serverName: '  ', maxUsers: '0', textMessageLength: 'abc', maxAttachmentMb: '-1', maxAvatarKb: '1.234', messageBurst: '2.5', channelNestingLimit: '' }
    const e = validateServerConfig(f)
    expect(Object.keys(e).sort()).toEqual(['channelNestingLimit', 'maxAttachmentMb', 'maxAvatarKb', 'maxUsers', 'messageBurst', 'serverName', 'textMessageLength'])
    expect(e.serverName).toMatch(/name/)
    expect(isServerConfigDirty(c, f)).toBe(true)
    expect(serverConfigChanges(c, f)).toEqual({})
    expect(validateServerConfig({ ...formFromConfig(c), serverName: 'é'.repeat(65) }).serverName).toMatch(/128 bytes/)
    expect(validateServerConfig({ ...formFromConfig(c), maxAttachmentMb: '0' })).toEqual({})
  })

  it('offers the bandwidth choices, keeping a current value that is not one of them', () => {
    expect(bandwidthOptions(72000).map((o) => o.label)).toEqual(['48 kbit/s', '72 kbit/s', '96 kbit/s', '128 kbit/s', '192 kbit/s'])
    expect(bandwidthOptions(60000).map((o) => o.value)).toEqual(['48000', '60000', '72000', '96000', '128000', '192000'])
    expect(bandwidthOptions(0).at(-1)).toEqual({ value: '0', label: 'No limit' })
  })

  it('the welcome editor changes only the welcome text, and only when edited', () => {
    expect(welcomeChange('Hi', 'Hi')).toBeNull()
    expect(welcomeChange('Hi', 'Hello')).toEqual({ welcomeText: 'Hello' })
    expect(welcomeChange('Hi', '')).toEqual({ welcomeText: '' })
  })

  it('holds to the server’s ranges', () => {
    const f = formFromConfig(c)
    expect(validateServerConfig({ ...f, maxUsers: '100001' }).maxUsers).toMatch(/1 to 100,000/)
    expect(validateServerConfig({ ...f, messageLimit: '0' })).toEqual({})
    expect(validateServerConfig({ ...f, messageLimit: '1001' }).messageLimit).toBeDefined()
    expect(validateServerConfig({ ...f, maxAttachmentMb: '257' }).maxAttachmentMb).toBeDefined()
    expect(validateServerConfig({ ...f, maxAvatarKb: '16385' }).maxAvatarKb).toBeDefined()
    expect(serverConfigChanges(c, { ...f, maxUsers: '100001' })).toEqual({})
  })

  it('puts a server refusal under the field it names', () => {
    expect(serverErrorField('max_users must be between 1 and 100000')).toBe('maxUsers')
    expect(serverErrorField('message_burst: must be at least 1')).toBe('messageBurst')
    expect(serverErrorField('message_limit must be at most 1000')).toBe('messageLimit')
    expect(serverErrorField('welcome_text must be at most 5000 bytes (max_comment_length)')).toBe('welcomeText')
    expect(serverErrorField('reset: "bogus" is not a setting')).toBeNull()
    expect(formFieldOf('maxAttachmentBytes')).toBe('maxAttachmentMb')
    expect(formFieldOf('maxAvatarBytes')).toBe('maxAvatarKb')
    expect(formFieldOf('serverName')).toBe('serverName')
    expect(formFieldOf('welcomeText')).toBeNull()
  })
})
