import { describe, expect, it } from 'vitest'
import {
  GUARD_MS,
  MAX_WAIT_MS,
  QUIET_MS,
  RESUME_MAX_AGE_MS,
  decide,
  guarded,
  isOwnServer,
  onLoad,
  parseGuard,
  parseResume,
  reloadUrl,
  stripReloadParam,
  type DecideInput,
} from './decide'

const NOW = 1_700_000_000_000

const base = (o: Partial<DecideInput> = {}): DecideInput => ({
  page: 'old',
  server: 'new',
  session: 'none',
  busy: false,
  quietMs: 0,
  waitingSince: null,
  guard: null,
  now: NOW,
  ...o,
})

describe('decide', () => {
  it('does nothing without both ids or when they match', () => {
    expect(decide(base({ page: null }))).toEqual({ kind: 'none' }) // vite dev
    expect(decide(base({ server: null }))).toEqual({ kind: 'none' }) // server without an id
    expect(decide(base({ server: 'old' }))).toEqual({ kind: 'none' })
  })

  it('reloads the join form at once, without a resume', () => {
    expect(decide(base())).toEqual({ kind: 'reload', target: 'new', resume: false })
  })

  it('leaves a first connection attempt alone: it checks the id itself', () => {
    expect(decide(base({ session: 'attempting' }))).toEqual({ kind: 'none' })
  })

  it('reloads a dropped session and joins again', () => {
    expect(decide(base({ session: 'down', busy: true }))).toEqual({ kind: 'reload', target: 'new', resume: true })
  })

  it('does not cut a live call: waits while busy or not quiet long enough', () => {
    expect(decide(base({ session: 'up', busy: true, waitingSince: NOW - 1000 }))).toEqual({ kind: 'wait', target: 'new' })
    expect(decide(base({ session: 'up', quietMs: QUIET_MS - 1 }))).toEqual({ kind: 'wait', target: 'new' })
  })

  it('reloads a live session once it has been quiet for QUIET_MS', () => {
    expect(decide(base({ session: 'up', quietMs: QUIET_MS }))).toEqual({ kind: 'reload', target: 'new', resume: true })
  })

  it('reloads a busy live session after MAX_WAIT_MS at most', () => {
    const waiting = base({ session: 'up', busy: true })
    expect(decide({ ...waiting, waitingSince: NOW - MAX_WAIT_MS + 1 }).kind).toBe('wait')
    expect(decide({ ...waiting, waitingSince: NOW - MAX_WAIT_MS })).toEqual({ kind: 'reload', target: 'new', resume: true })
  })

  it('the loop guard turns any reload into an offer, for its target only', () => {
    const guard = { target: 'new', from: 'old', at: NOW - 1000 }
    for (const session of ['none', 'down', 'up'] as const) {
      expect(decide(base({ session, guard, quietMs: QUIET_MS }))).toEqual({ kind: 'offer', target: 'new' })
    }
    // Another target (the server moved on again) updates as usual.
    expect(decide(base({ guard, server: 'newer' }))).toEqual({ kind: 'reload', target: 'newer', resume: false })
    // An expired guard allows one more try.
    expect(decide(base({ guard: { ...guard, at: NOW - GUARD_MS } })).kind).toBe('reload')
  })
})

describe('guarded / onLoad', () => {
  const guard = { target: 'new', from: 'old', at: NOW - 5000 }

  it('guards only the same page and target within GUARD_MS', () => {
    expect(guarded(guard, 'old', 'new', NOW)).toBe(true)
    expect(guarded(guard, 'other', 'new', NOW)).toBe(false)
    expect(guarded(guard, 'old', 'other', NOW)).toBe(false)
    expect(guarded(guard, 'old', 'new', guard.at + GUARD_MS)).toBe(false)
    expect(guarded(null, 'old', 'new', NOW)).toBe(false)
  })

  it('tells an update that worked from one that did not', () => {
    expect(onLoad('new', guard, NOW)).toEqual({ kind: 'updated' })
    expect(onLoad('old', guard, NOW)).toEqual({ kind: 'stale', guard })
    expect(onLoad('old', null, NOW)).toEqual({ kind: 'fresh' })
    expect(onLoad(null, guard, NOW)).toEqual({ kind: 'fresh' })
    // A guard from long ago says nothing about this load.
    expect(onLoad('new', { ...guard, at: NOW - GUARD_MS }, NOW)).toEqual({ kind: 'fresh' })
    expect(onLoad('old', { ...guard, at: NOW - GUARD_MS }, NOW)).toEqual({ kind: 'fresh' })
  })
})

describe('records', () => {
  it('parses the guard, rejecting anything malformed', () => {
    expect(parseGuard(JSON.stringify({ target: 'a', from: 'b', at: 1 }))).toEqual({ target: 'a', from: 'b', at: 1 })
    for (const raw of [null, '', 'nope', '[]', '{"target":"a","from":"b"}', '{"target":1,"from":"b","at":1}']) {
      expect(parseGuard(raw)).toBeNull()
    }
  })

  it('parses a fresh resume record and drops old or malformed ones', () => {
    const rec = { address: '', name: 'alice', channel: 3, password: false, at: NOW - 1000 }
    expect(parseResume(JSON.stringify(rec), NOW)).toEqual(rec)
    expect(parseResume(JSON.stringify({ ...rec, channel: undefined }), NOW)).toEqual({ address: '', name: 'alice', password: false, at: rec.at })
    expect(parseResume(JSON.stringify({ ...rec, channel: -1 }), NOW)?.channel).toBeUndefined()
    expect(parseResume(JSON.stringify({ ...rec, password: 'yes' }), NOW)?.password).toBe(false)
    expect(parseResume(JSON.stringify({ ...rec, at: NOW - RESUME_MAX_AGE_MS - 1 }), NOW)).toBeNull()
    expect(parseResume(JSON.stringify({ ...rec, name: '  ' }), NOW)).toBeNull()
    expect(parseResume('{', NOW)).toBeNull()
    expect(parseResume(null, NOW)).toBeNull()
  })

  it('a resume record never carries a password, even when one is in the input', () => {
    const r = parseResume(JSON.stringify({ address: 'h:1', name: 'a', password: true, at: NOW, secret: 'pw', tokens: ['t'] }), NOW)
    expect(r).toEqual({ address: 'h:1', name: 'a', password: true, at: NOW })
  })
})

describe('urls', () => {
  it('adds the cache-busting parameter and keeps every other one', () => {
    const u = reloadUrl('https://h:8443/?transport=relay#x', 'abc')
    expect(new URL(u).searchParams.get('transport')).toBe('relay')
    expect(new URL(u).searchParams.get('_ui')).toBe('abc')
    expect(stripReloadParam(u)).toBe('https://h:8443/?transport=relay#x')
    expect(stripReloadParam('https://h:8443/?transport=relay')).toBeNull()
    expect(stripReloadParam(reloadUrl('https://h:8443/', 'abc'))).toBe('https://h:8443/')
  })

  it('compares ids only for the page\'s own server', () => {
    expect(isOwnServer(undefined, 'h:8443')).toBe(true)
    expect(isOwnServer('', 'h:8443')).toBe(true)
    expect(isOwnServer('h:8443', 'h:8443')).toBe(true)
    expect(isOwnServer('https://H:8443/', 'h:8443')).toBe(true)
    expect(isOwnServer('other:8443', 'h:8443')).toBe(false)
    expect(isOwnServer('h:9443', 'h:8443')).toBe(false)
    expect(isOwnServer('https://h', 'h')).toBe(true)
    expect(isOwnServer('h:443', 'h')).toBe(true)
    expect(isOwnServer('::bad::', 'h')).toBe(false)
  })
})
