import { describe, expect, it } from 'vitest'
import { Perm, type ServerEvent } from './domain'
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

  it('changes and resets server settings, broadcast as a config event', async () => {
    const { engine, clock, events } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    const set = await engine.send({ type: 'serverConfigSet', changes: { serverName: 'Den', textMessageLength: 4, welcomeText: 'new', screenShareEnabled: false } })
    expect(set.ok).toBe(true)
    expect(events.at(-1)).toMatchObject({
      kind: 'config',
      config: { serverName: 'Den', textMessageLength: 4, screenShare: { enabled: false } },
      welcomeText: 'new',
      actor: FAKE_SELF_SESSION,
    })
    expect(await engine.send({ type: 'text', channels: [0], message: 'too long' })).toMatchObject({ ok: false, error: { code: 'text-too-long' } })
    expect(await engine.send({ type: 'serverConfigSet', changes: { maxUsers: 0 } })).toMatchObject({
      ok: false,
      error: { code: 'invalid-argument', message: expect.stringMatching(/^max_users /) },
    })
    expect(await engine.send({ type: 'serverConfigSet', changes: { maxUsers: 5 }, reset: ['maxUsers'] })).toMatchObject({ ok: false, error: { code: 'invalid-argument' } })
    expect((await engine.send({ type: 'serverConfigSet', changes: {}, reset: ['serverName', 'welcomeText'] })).ok).toBe(true)
    const last = events.at(-1)
    expect(last).toMatchObject({ kind: 'config', config: { serverName: 'Fake Neo', textMessageLength: 4 } })
    expect(last?.kind === 'config' && last.welcomeText).toMatch(/fake server/)
    // A reconnect's snapshot carries the settings in effect.
    engine.disconnect()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    expect(events.filter((e) => e.kind === 'sync').at(-1)).toMatchObject({ config: { textMessageLength: 4 } })
  })

  it('answers serverStatusGet with moving numbers built from its users, for admins only', async () => {
    const { engine, clock } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    const a = await engine.send({ type: 'serverStatusGet' })
    const b = await engine.send({ type: 'serverStatusGet' })
    if (!a.ok || !b.ok) throw new Error('denied')
    const users = engine.snapshotUsers()
    expect(a.value.overview.users).toBe(users.length)
    expect(a.value.network.sessions.map((s) => s.session).sort()).toEqual(users.map((u) => u.session).sort())
    expect(a.value.shares.length).toBeGreaterThan(0)
    for (const sh of a.value.shares) {
      expect(users.find((u) => u.session === sh.sharer)?.screenShare).toBeTruthy()
      expect(sh.layers.length).toBeGreaterThan(0)
    }
    expect(a.value.load.cpuHistory.length).toBe(60)
    // One sample later: the history moved by one.
    expect(b.value.load.cpuHistory.slice(0, -1)).toEqual(a.value.load.cpuHistory.slice(1))
    expect(b.value.uptimeSecs).toBe(a.value.uptimeSecs + 1)
    expect(new Set(a.value.problems.map((p) => p.severity))).toEqual(new Set(['info', 'warning', 'error']))
    expect(a.value.problems.some((p) => !p.active)).toBe(true)
    expect(a.value.network.kinds.map((k) => k.name)).toEqual(['voice', 'share-video', 'share-audio', 'camera-video', 'control', 'blobs'])

    // Without Write in root: denied, as the server does.
    await engine.send({ type: 'aclSet', channel: 0, inheritAcls: true, groups: [], acls: [{ applyHere: true, applySubs: true, inherited: false, group: 'all', grant: 0, deny: Perm.Write }] })
    expect(await engine.send({ type: 'serverStatusGet' })).toMatchObject({ ok: false, error: { code: 'permission-denied', permission: Perm.Write } })
  })

  it('reflects self mute and deafen from setTransmit, independently', () => {
    const { engine, clock, events } = setup()
    engine.connect({ name: 'Zed' })
    clock.advance(1000)
    // Each toggle's delta carries only its own flag.
    const last = () => (events.at(-1) as { kind: string; user: Record<string, unknown> })
    engine.setTransmit({ selfDeaf: true })
    expect(last()).toMatchObject({ kind: 'userState', user: { selfDeaf: true } })
    expect(last().user).not.toHaveProperty('selfMute')
    engine.setTransmit({ selfMute: true })
    engine.setTransmit({ selfMute: false })
    expect(last().user).toMatchObject({ selfMute: false })
    expect(last().user).not.toHaveProperty('selfDeaf')
    engine.setTransmit({ selfDeaf: false })
    expect(last().user).toMatchObject({ selfDeaf: false })
    expect(last().user).not.toHaveProperty('selfMute')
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

describe('FakeEngine screen sharing', () => {
  function connected() {
    const h = setup()
    const local: string[] = []
    h.engine.on('localShare', (s) => local.push(s.phase))
    h.engine.connect({ name: 'Zed' })
    h.clock.advance(1000)
    return { ...h, local }
  }
  const selfShare = (e: FakeEngine) => e.snapshotUsers().find((u) => u.session === FAKE_SELF_SESSION)?.screenShare ?? null

  it('the snapshot has Alice sharing with audio here and Carol without in Gaming', () => {
    const { events } = connected()
    const sync = events[0]
    if (sync?.kind !== 'sync') throw new Error('no sync')
    const alice = sync.users.find((u) => u.name === 'Alice')!
    const carol = sync.users.find((u) => u.name === 'Carol')!
    expect(alice.screenShare).toMatchObject({ hasAudio: true, audioChannels: 2, codec: 'vp09.00.10.08' })
    expect(carol.screenShare).toMatchObject({ hasAudio: false, audioChannels: 0 })
  })

  it('startShare walks starting -> live, announces the share, then toggles audio and stops', async () => {
    const { engine, clock, events, local } = connected()
    expect(await engine.shareSupport()).toEqual({ encode: true, decode: true })
    const started = engine.startShare({ audio: true })
    clock.advance(200)
    expect(await started).toEqual({ ok: true })
    expect(local).toEqual(['starting', 'live'])
    expect(engine.shareState().local).toMatchObject({ phase: 'live', hasAudio: true, audioCaptured: true })
    expect(selfShare(engine)).toMatchObject({ hasAudio: true, audioChannels: 2 })
    expect(events.some((e) => e.kind === 'screenShareStarted')).toBe(true)

    expect((await engine.setShareAudio(false)).ok).toBe(true)
    expect(selfShare(engine)?.hasAudio).toBe(false)
    expect(engine.shareState().local).toMatchObject({ phase: 'live', hasAudio: false })

    engine.stopShare()
    expect(selfShare(engine)).toBeNull()
    expect(events.at(-1)).toMatchObject({ kind: 'userState', user: { session: FAKE_SELF_SESSION, screenShare: null } })
    expect(local.at(-1)).toBe('idle')
    expect(local.filter((p) => p === 'idle')).toHaveLength(1)
  })

  it('share modes: starts in the mode asked for and switches mid-share, restarting the share at the mode\'s rate', async () => {
    const { engine, clock, local } = connected()
    const started = engine.startShare({ audio: true, mode: 'quality' })
    clock.advance(200)
    expect(await started).toEqual({ ok: true })
    expect(engine.shareState().local).toMatchObject({ phase: 'live', mode: 'quality', framerate: 5 })
    expect(selfShare(engine)).toMatchObject({ framerate: 5 })
    const firstId = (engine.shareState().local as { shareId: number }).shareId
    const sw = engine.setShareMode('fast')
    clock.advance(200)
    expect(await sw).toEqual({ ok: true })
    expect(engine.shareState().local).toMatchObject({ phase: 'live', mode: 'fast', framerate: 30, hasAudio: true, audioCaptured: true })
    expect((engine.shareState().local as { shareId: number }).shareId).not.toBe(firstId)
    expect(selfShare(engine)).toMatchObject({ framerate: 30, hasAudio: true })
    expect(local.slice(-3)).toEqual(['live', 'starting', 'live'])
    expect(await engine.setShareMode('fast')).toEqual({ ok: true })
    engine.stopShare()
    expect(await engine.setShareMode('quality')).toMatchObject({ ok: false })
  })

  it('a share captured without audio cannot turn audio on', async () => {
    const { engine, clock } = connected()
    const started = engine.startShare({ audio: false })
    clock.advance(200)
    await started
    expect(await engine.setShareAudio(true)).toMatchObject({ ok: false, error: { code: 'invalid-argument' } })
  })

  it('a refused share reports the error and goes back to idle', async () => {
    const { engine, clock } = connected()
    engine.failNextShare('Screen picker cancelled.')
    const started = engine.startShare({ audio: false })
    clock.advance(200)
    expect(await started).toEqual({ ok: false, error: 'Screen picker cancelled.' })
    expect(engine.shareState().local).toEqual({ phase: 'idle', error: 'Screen picker cancelled.' })
  })

  it('shareSupport can be lowered; startShare and watch honour it', async () => {
    const { engine } = connected()
    engine.setShareSupport({ encode: false, decode: false, reason: 'No VP9 here.' })
    expect(await engine.startShare({ audio: false })).toEqual({ ok: false, error: 'No VP9 here.' })
    expect(await engine.watch(2)).toMatchObject({ ok: false })
  })

  it('watch: only a sharer in your channel; draws, reports stats, records the volume', async () => {
    const { engine, clock } = connected()
    expect(await engine.watch(4)).toMatchObject({ ok: false, error: { code: 'invalid-argument' } }) // Carol, other channel
    expect(await engine.watch(3)).toMatchObject({ ok: false, error: { code: 'not-found' } }) // Bob is not sharing
    const stats: unknown[] = []
    engine.on('shareStats', (s) => stats.push(s))
    expect((await engine.watch(2)).ok).toBe(true)
    const transferred = { width: 0, height: 0, getContext: () => null } as unknown as OffscreenCanvas
    engine.attachShareCanvas(2, { transferControlToOffscreen: () => transferred })
    clock.advance(1100)
    expect(transferred.width).toBe(1280)
    expect(stats.at(-1)).toMatchObject({ incoming: { 2: { session: 2, width: 1280, height: 720 } } })
    engine.setShareVolume(2, { volume: 0.5 })
    engine.setShareVolume(2, { muted: true })
    expect(engine.shareState().volumes[2]).toEqual({ volume: 0.5, muted: true })
    engine.unwatch(2)
    expect(engine.shareState()).toMatchObject({ watching: [], canvases: [] })
  })

  it('moving ends your share and your subscriptions; a sharer moving ends theirs', async () => {
    const { engine, clock, local } = connected()
    await engine.watch(2)
    const started = engine.startShare({ audio: false })
    clock.advance(200)
    await started
    await engine.send({ type: 'userState', session: 2, channel: 2 })
    expect(engine.snapshotUsers().find((u) => u.session === 2)?.screenShare).toBeNull()
    expect(engine.shareState().watching).toEqual([])
    await engine.send({ type: 'userState', channel: 2 })
    expect(selfShare(engine)).toBeNull()
    expect(local.at(-1)).toBe('idle')
  })

  it('a reconnect restarts a live share with a new id and drops subscriptions', async () => {
    const { engine, clock, local } = connected()
    await engine.watch(2)
    const started = engine.startShare({ audio: true })
    clock.advance(200)
    await started
    const before = selfShare(engine)!.shareId
    engine.simulateReconnect(500)
    expect(local.at(-1)).toBe('starting')
    expect(engine.shareState().watching).toEqual([])
    clock.advance(1000)
    expect(local.at(-1)).toBe('live')
    expect(selfShare(engine)?.shareId).not.toBe(before)
    expect(selfShare(engine)?.hasAudio).toBe(true)
  })

  it('setRemoteShare starts and ends a remote share', () => {
    const { engine } = connected()
    engine.setRemoteShare(3, false)
    expect(engine.snapshotUsers().find((u) => u.session === 3)?.screenShare).toMatchObject({ hasAudio: false })
    engine.setRemoteShare(3, null)
    expect(engine.snapshotUsers().find((u) => u.session === 3)?.screenShare).toBeNull()
  })
})
