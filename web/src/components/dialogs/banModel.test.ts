import { describe, expect, it } from 'vitest'
import type { Ban } from '../../contracts/domain'
import {
  EMPTY_BAN_DRAFT,
  banExpiry,
  banFromTarget,
  banFromDraft,
  draftFromBan,
  durationLabel,
  filterBans,
  formatAddress,
  formatExpiry,
  ipFamily,
  isExpired,
  parseAddressMask,
  parseFingerprint,
  pruneExpired,
  removeBan,
  upsertBan,
  validateBanDraft,
} from './banModel'

const H = 3_600_000
const NOW = 1_700_000_000_000
const ban = (p: Partial<Ban> = {}): Ban => ({ maskBits: 32, address: '203.0.113.7', name: 'x', reason: '', start: NOW - H, durationS: 0, ...p })

describe('addresses', () => {
  it.each([
    ['203.0.113.7', { address: '203.0.113.7', maskBits: 32 }],
    ['203.0.113.0/24', { address: '203.0.113.0', maskBits: 24 }],
    ['2001:db8::1', { address: '2001:db8::1', maskBits: 128 }],
    ['2001:db8::/32', { address: '2001:db8::', maskBits: 32 }],
    ['::ffff:1.2.3.4', { address: '::ffff:1.2.3.4', maskBits: 128 }],
    [' 10.0.0.1 ', { address: '10.0.0.1', maskBits: 32 }],
  ])('parses %s', (input, out) => expect(parseAddressMask(input)).toEqual(out))

  it.each(['', '256.1.1.1', '1.2.3', '1.2.3.4/33', '1.2.3.4/0', '1.2.3.4/x', '2001:db8::/129', 'example.com', '1.2.3.4/24/8', '01.2.3.4', 'gggg::1', '[::1]'])(
    'rejects %j',
    (input) => expect(parseAddressMask(input)).toBeNull(),
  )

  it('families and formatting', () => {
    expect(ipFamily('1.2.3.4')).toBe(4)
    expect(ipFamily('::1')).toBe(6)
    expect(ipFamily('nope')).toBeNull()
    expect(formatAddress(ban())).toBe('203.0.113.7')
    expect(formatAddress(ban({ maskBits: 24 }))).toBe('203.0.113.7/24')
    expect(formatAddress(ban({ address: '2001:db8::', maskBits: 32 }))).toBe('2001:db8::/32')
    expect(formatAddress(ban({ address: '2001:db8::1', maskBits: 128 }))).toBe('2001:db8::1')
    expect(formatAddress({ ...ban(), address: undefined })).toBe('')
  })
})

describe('expiry', () => {
  it('permanent, running and expired', () => {
    expect(banExpiry(ban())).toBeNull()
    expect(formatExpiry(ban(), NOW)).toBe('permanent')
    expect(formatExpiry(ban({ durationS: 3 * 3600 }), NOW)).toBe('in 2 h')
    expect(formatExpiry(ban({ durationS: 7 * 86400 }), NOW)).toBe('in 6 days')
    expect(isExpired(ban({ durationS: 1800 }), NOW)).toBe(true)
    expect(formatExpiry(ban({ durationS: 1800 }), NOW)).toBe('expired')
    expect(isExpired(ban(), NOW)).toBe(false)
  })

  it('duration labels', () => {
    expect(durationLabel(0)).toBe('Permanent')
    expect(durationLabel(86400)).toBe('1 day')
    expect(durationLabel(5400)).toBe('1 h 30 min')
  })
})

describe('drafts', () => {
  it('validates', () => {
    expect(validateBanDraft(EMPTY_BAN_DRAFT)).toHaveProperty('match')
    expect(validateBanDraft({ ...EMPTY_BAN_DRAFT, address: '1.2.3.4/40' })).toHaveProperty('address')
    expect(validateBanDraft({ ...EMPTY_BAN_DRAFT, fingerprint: 'abc' })).toHaveProperty('fingerprint')
    expect(validateBanDraft({ ...EMPTY_BAN_DRAFT, fingerprint: 'A'.repeat(64) })).toEqual({})
    expect(validateBanDraft({ ...EMPTY_BAN_DRAFT, address: '10.0.0.0/8' })).toEqual({})
  })

  it('round trips and normalises', () => {
    const b = ban({ maskBits: 24, fingerprint: 'ab'.repeat(32), reason: 'spam', durationS: 86400 })
    expect(banFromDraft(draftFromBan(b), b.start)).toEqual(b)
    const fresh = banFromDraft({ address: ' ', fingerprint: 'AB'.repeat(32), name: ' n ', reason: ' r ', durationS: 3600.7 }, NOW)
    expect(fresh).toEqual({ maskBits: 0, fingerprint: 'ab'.repeat(32), name: 'n', reason: 'r', start: NOW, durationS: 3600 })
    expect(fresh).not.toHaveProperty('address')
  })
})

describe('list edits', () => {
  const list = [ban({ name: 'a' }), ban({ name: 'b', durationS: 60 }), ban({ name: 'c', fingerprint: 'cd'.repeat(32), address: undefined, maskBits: 0 })]

  it('upsert appends or replaces without mutating', () => {
    const added = upsertBan(list, null, ban({ name: 'd' }))
    expect(added.map((b) => b.name)).toEqual(['a', 'b', 'c', 'd'])
    const replaced = upsertBan(list, 1, ban({ name: 'B' }))
    expect(replaced.map((b) => b.name)).toEqual(['a', 'B', 'c'])
    expect(list.map((b) => b.name)).toEqual(['a', 'b', 'c'])
    expect(upsertBan(list, 99, ban({ name: 'z' }))).toHaveLength(4)
  })

  it('remove and prune', () => {
    expect(removeBan(list, 0).map((b) => b.name)).toEqual(['b', 'c'])
    expect(pruneExpired(list, NOW).map((b) => b.name)).toEqual(['a', 'c'])
  })

  it('filter matches name, address and fingerprint', () => {
    expect(filterBans(list, '')).toEqual([0, 1, 2])
    expect(filterBans(list, 'B')).toEqual([1])
    expect(filterBans(list, '203.0')).toEqual([0, 1])
    expect(filterBans(list, 'cdcd')).toEqual([2])
  })
})

describe('one-field ban targets', () => {
  const FP = 'ab'.repeat(32)
  const people = [{ name: 'Griefer42', fingerprint: FP.toUpperCase() }, { name: 'nokey' }]

  it('reads an address with or without a mask', () => {
    expect(banFromTarget(' 203.0.113.0/24 ', people, ' spam ', 86_400, NOW)).toEqual({
      ban: { name: '', reason: 'spam', start: NOW, durationS: 86_400, address: '203.0.113.0', maskBits: 24 },
    })
    expect(banFromTarget('2001:db8::1', people, '', 0, NOW)).toMatchObject({ ban: { address: '2001:db8::1', maskBits: 128 } })
  })

  it('reads a fingerprint, colons or not', () => {
    expect(parseFingerprint(FP.toUpperCase().match(/../g)!.join(':'))).toBe(FP)
    expect(parseFingerprint('abc')).toBeNull()
    expect(banFromTarget(FP, people, '', 3600, NOW)).toEqual({ ban: { name: '', reason: '', start: NOW, durationS: 3600, maskBits: 0, fingerprint: FP } })
  })

  it('a connected person’s name bans their key, under their name', () => {
    expect(banFromTarget('griefer42', people, 'mic spam', 0, NOW)).toEqual({
      ban: { name: 'Griefer42', reason: 'mic spam', start: NOW, durationS: 0, maskBits: 0, fingerprint: FP },
    })
  })

  it('says why it cannot ban', () => {
    expect(banFromTarget('  ', people, '', 0, NOW)).toEqual({ error: expect.stringMatching(/Enter/) })
    expect(banFromTarget('nokey', people, '', 0, NOW)).toEqual({ error: expect.stringMatching(/Nobody connected/) })
    expect(banFromTarget('300.1.1.1', people, '', 0, NOW)).toEqual({ error: expect.stringMatching(/Not a valid address/) })
  })
})
