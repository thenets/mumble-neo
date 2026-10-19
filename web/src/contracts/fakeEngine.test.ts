import { describe, expect, it } from 'vitest'
import type { ServerEvent } from './domain'
import type { ConnectionStatus } from './engine'
import { FAKE_SELF_SESSION, FakeEngine } from './fakeEngine'

/** A manual clock: run() fires due timers in order. */
function scheduler() {
  let now = 0
  let seq = 0
  const queue: { at: number; seq: number; f: () => void }[] = []
  return {
    setTimeout: (f: () => void, ms: number) => {
      const t = { at: now + ms, seq: seq++, f }
      queue.push(t)
      return t
    },
    clearTimeout: (h: unknown) => {
      const i = queue.indexOf(h as (typeof queue)[number])
      if (i >= 0) queue.splice(i, 1)
    },
    now: () => now,
    advance(ms: number) {
      const until = now + ms
      for (;;) {
        queue.sort((a, b) => a.at - b.at || a.seq - b.seq)
        const next = queue[0]
        if (!next || next.at > until) break
        queue.shift()
        now = next.at
        next.f()
      }
      now = until
    },
  }
}

function setup(script = false) {
  const clock = scheduler()
  const engine = new FakeEngine({ script, ...clock })
  const statuses: ConnectionStatus[] = []
  const events: ServerEvent[] = []
  engine.on('status', (s) => statuses.push(s))
  engine.on('event', (e) => events.push(e))
  return { engine, clock, statuses, events }
}

describe('FakeEngine', () => {
  it('walks the phases and syncs a snapshot', () => {
    const { engine, clock, statuses, events } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    expect(statuses.map((s) => s.phase)).toEqual(['fetching-info', 'connecting', 'authenticating', 'syncing', 'connected'])
    const sync = events[0]
    expect(sync?.kind).toBe('sync')
    if (sync?.kind !== 'sync') return
    expect(sync.session).toBe(FAKE_SELF_SESSION)
    expect(sync.users.find((u) => u.session === FAKE_SELF_SESSION)?.name).toBe('Zed')
    // Parents before children.
    const seen = new Set<number>()
    for (const c of sync.channels) {
      if (c.parent !== null) expect(seen.has(c.parent)).toBe(true)
      seen.add(c.id)
    }
  })

  it('accepts a listener orientation (no-op)', () => {
    const { engine } = setup()
    expect(() => engine.setOrientation({ x: 0, y: 0, z: 1 }, { x: 0, y: 1, z: 0 })).not.toThrow()
  })

  it('rejects a taken name with a field-mapped error', () => {
    const { engine, clock, statuses } = setup()
    engine.connect({ name: 'alice' })
    clock.advance(1000)
    const last = statuses.at(-1)
    expect(last).toMatchObject({ phase: 'idle', error: { code: 'name-taken', field: 'name' } })
  })

  it('answers commands with deltas and typed replies', async () => {
    const { engine, clock, events } = setup()
    expect(await engine.send({ type: 'banListGet' })).toMatchObject({ ok: false, error: { code: 'disconnected' } })
    engine.connect({ name: 'Zed' })
    clock.advance(1000)

    const moved = await engine.send({ type: 'userState', channel: 2 })
    expect(moved.ok).toBe(true)
    expect(events.at(-1)).toMatchObject({ kind: 'userState', user: { session: FAKE_SELF_SESSION, channel: 2 } })

    const created = await engine.send({ type: 'channelCreate', parent: 0, name: 'New room' })
    expect(created.ok && created.value.channel).toBeGreaterThan(5)

    const denied = await engine.send({ type: 'userState', channel: 5 })
    expect(denied).toMatchObject({ ok: false, error: { code: 'permission-denied', permission: 0x4 } })

    const acl = await engine.send({ type: 'aclGet', channel: 2 })
    expect(acl.ok && acl.value.acls.length).toBeGreaterThan(0)

    const versions = events.flatMap((e) => ('version' in e ? [e.version] : []))
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    expect(new Set(versions).size).toBe(versions.length)
  })

  it('reflects self mute from setTransmit', () => {
    const { engine, clock, events } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    engine.setTransmit({ selfDeaf: true })
    expect(events.at(-1)).toMatchObject({ kind: 'userState', user: { selfDeaf: true, selfMute: true } })
  })

  it('runs the ambient script: talking, a join and a chat line', () => {
    const { engine, clock, events } = setup(true)
    const talking: number[] = []
    engine.on('talking', (t) => t.on && talking.push(t.session))
    engine.connect({ name: 'Zed' })
    clock.advance(10_000)
    expect(talking.length).toBeGreaterThan(0)
    expect(events.some((e) => e.kind === 'userState' && e.user.name === 'Eve')).toBe(true)
    expect(events.some((e) => e.kind === 'text')).toBe(true)
    engine.disconnect()
    expect(engine.status().phase).toBe('idle')
  })

  it('keyList honours userId', async () => {
    const { engine, clock } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    const own = await engine.send({ type: 'keyList' })
    expect(own.ok && own.value).toHaveLength(1)
    const alice = await engine.send({ type: 'keyList', userId: 1 })
    expect(alice.ok && alice.value).toHaveLength(2)
    expect(alice.ok && alice.value[0]).toBe('2'.padStart(64, 'a'))
    expect(alice.ok && own.ok && alice.value).not.toContain(own.ok && own.value[0])
    expect(await engine.send({ type: 'keyList', userId: 999 })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('aclSet and tokens report the permissions the ACL gives you', async () => {
    const { engine, clock, events } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    const before = await engine.send({ type: 'permissionQuery', channel: 2 })
    const full = before.ok ? before.value.permissions : 0
    // Deny Write (0x1) to everyone in Gaming.
    await engine.send({ type: 'aclSet', channel: 2, inheritAcls: true, groups: [], acls: [{ applyHere: true, applySubs: true, inherited: false, group: 'all', grant: 0, deny: 0x1 }] })
    expect(events.at(-1)).toMatchObject({ kind: 'permission', channel: 2, permissions: full & ~0x1, flush: true })
    const sub = await engine.send({ type: 'permissionQuery', channel: 2 })
    expect(sub.ok && sub.value.permissions).toBe(full & ~0x1)
    // Root is untouched.
    const root = await engine.send({ type: 'permissionQuery', channel: 0 })
    expect(root.ok && root.value.permissions).toBe(full)
    // A token group: deny Enter (0x4) at root to holders of #secret, then claim it.
    await engine.send({ type: 'aclSet', channel: 0, inheritAcls: false, groups: [], acls: [{ applyHere: true, applySubs: true, inherited: false, group: 'all', grant: full, deny: 0 }, { applyHere: true, applySubs: false, inherited: false, group: '#secret', grant: 0, deny: 0x4 }] })
    await engine.send({ type: 'tokens', tokens: ['secret'] })
    expect(events.at(-1)).toMatchObject({ kind: 'permission', channel: 0, permissions: full & ~0x4, flush: true })
  })
})
