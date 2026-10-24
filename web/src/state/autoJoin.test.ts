import { describe, expect, it } from 'vitest'
import { autoJoin, parseJoinRecord, sameServer, type AutoJoinInput, type JoinRecord } from './autoJoin'

const HOST = 'voice.example:8443'

const rec = (o: Partial<JoinRecord> = {}): JoinRecord => ({ address: '', password: false, left: false, ...o })

const base = (o: Partial<AutoJoinInput> = {}): AutoJoinInput => ({
  record: rec(),
  name: 'Alice',
  address: '',
  password: '',
  resume: false,
  host: HOST,
  ...o,
})

describe('autoJoin', () => {
  it('joins again a server that took no password', () => {
    expect(autoJoin(base())).toEqual({ kind: 'join', name: 'Alice', address: '', password: '' })
  })

  it('joins again with the remembered password', () => {
    expect(autoJoin(base({ record: rec({ password: true }), password: 'opensesame' }))).toEqual({
      kind: 'join',
      name: 'Alice',
      address: '',
      password: 'opensesame',
    })
  })

  it('asks for the password when the last join used one and none is remembered', () => {
    expect(autoJoin(base({ record: rec({ password: true }) }))).toEqual({ kind: 'form', reason: 'needs-password' })
  })

  it('sends a remembered password even to a server that took none last time', () => {
    expect(autoJoin(base({ password: 'spare' }))).toMatchObject({ kind: 'join', password: 'spare' })
  })

  it('shows the form to a first-time visitor', () => {
    expect(autoJoin(base({ record: null }))).toEqual({ kind: 'form', reason: 'first-visit' })
  })

  it('stays on the form after Disconnect or Cancel', () => {
    expect(autoJoin(base({ record: rec({ left: true }) }))).toEqual({ kind: 'form', reason: 'left' })
    expect(autoJoin(base({ record: rec({ left: true, password: true }), password: 'x' }))).toEqual({ kind: 'form', reason: 'left' })
  })

  it('leaves an update resume to the update', () => {
    expect(autoJoin(base({ resume: true }))).toEqual({ kind: 'form', reason: 'resume' })
  })

  it('needs a remembered name', () => {
    expect(autoJoin(base({ name: '  ' }))).toEqual({ kind: 'form', reason: 'no-name' })
  })

  it('only joins the server the form would show (?address= or the default)', () => {
    expect(autoJoin(base({ address: 'other.example:8443' }))).toEqual({ kind: 'form', reason: 'other-server' })
    expect(autoJoin(base({ record: rec({ address: 'other.example:8443' }) }))).toEqual({ kind: 'form', reason: 'other-server' })
    expect(autoJoin(base({ record: rec({ address: 'other.example:8443' }), address: 'Other.Example:8443' }))).toMatchObject({
      kind: 'join',
      address: 'Other.Example:8443',
    })
    // The page's own server, spelled out or left empty.
    expect(autoJoin(base({ address: HOST }))).toMatchObject({ kind: 'join', address: HOST })
  })

  it('never carries an admin token or link code', () => {
    const r = autoJoin(base())
    expect(r.kind === 'join' && Object.keys(r).sort()).toEqual(['address', 'kind', 'name', 'password'])
  })
})

describe('sameServer', () => {
  it("reads '' as the page's host and ignores case, scheme and a trailing slash", () => {
    expect(sameServer('', HOST, HOST)).toBe(true)
    expect(sameServer('https://VOICE.example:8443/', HOST, HOST)).toBe(true)
    expect(sameServer('voice.example:9443', HOST, HOST)).toBe(false)
    expect(sameServer('a.example', 'b.example', HOST)).toBe(false)
  })
})

describe('parseJoinRecord', () => {
  it('reads what was written and rejects anything else', () => {
    expect(parseJoinRecord(JSON.stringify(rec({ address: 'x:1', password: true })))).toEqual(rec({ address: 'x:1', password: true }))
    expect(parseJoinRecord(JSON.stringify({ address: '' }))).toEqual(rec())
    expect(parseJoinRecord(null)).toBeNull()
    expect(parseJoinRecord('{')).toBeNull()
    expect(parseJoinRecord('[]')).toBeNull()
    expect(parseJoinRecord(JSON.stringify({ address: 1 }))).toBeNull()
  })
})
