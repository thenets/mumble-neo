import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { COMMAND_TYPES, type ClientCommand, type ServerConfigChanges, type ServerConfigField } from '../contracts/commands'
import { Perm } from '../contracts/domain'
import {
  ClientMessageSchema,
  Code,
  RemoveReason,
  ServerMessageSchema,
  type ServerMessage,
} from '../net/proto/gen/neo/v1/neo_pb'
import {
  addressFromText,
  addressToText,
  cameraConfig,
  cameraInfo,
  commandResult,
  permFromWire,
  SERVER_CONFIG_FIELDS,
  serverEvent,
  syncEvent,
  toClientMessage,
  userDelta,
  userFull,
} from './mapping'

/** Encode as the session would, decode as the server would. */
function wire(cmd: ClientCommand) {
  const m = create(ClientMessageSchema, { req: 1, msg: toClientMessage(cmd) })
  return fromBinary(ClientMessageSchema, toBinary(ClientMessageSchema, m))
}

function server(init: MessageInitShape<typeof ServerMessageSchema>): ServerMessage {
  return fromBinary(ServerMessageSchema, toBinary(ServerMessageSchema, create(ServerMessageSchema, init)))
}

const h = (n: number) => new Uint8Array(32).fill(n)

// One sample per command type, and what the server must decode from it.
const COMMANDS: { cmd: ClientCommand; expect: [string, Record<string, unknown>] }[] = [
  {
    cmd: {
      type: 'userState',
      selfMute: true,
      channel: 4,
      listeningAdd: [2, 3],
      listeningVolume: { 2: 0.5 },
      pluginContext: new Uint8Array([1, 2]),
      pluginIdentity: 'id',
    },
    expect: ['userState', { session: 0, selfMute: true, channelId: 4, listeningAdd: [2, 3], listeningVolume: { 2: 0.5 }, pluginContext: new Uint8Array([1, 2]), pluginIdentity: 'id' }],
  },
  { cmd: { type: 'channelCreate', parent: 0, name: 'x', temporary: true }, expect: ['channelCreate', { parent: 0, name: 'x', temporary: true, maxUsers: 0 }] },
  { cmd: { type: 'channelUpdate', channel: 3, name: 'y', linksAdd: [1] }, expect: ['channelUpdate', { channelId: 3, name: 'y', linksAdd: [1] }] },
  { cmd: { type: 'channelRemove', channel: 3 }, expect: ['channelRemove', { channelId: 3 }] },
  { cmd: { type: 'text', channels: [1], trees: [2], sessions: [5], message: 'hi', attachments: [h(1)] }, expect: ['text', { channelIds: [1], treeIds: [2], sessions: [5], message: 'hi', attachments: [h(1)] }] },
  {
    cmd: { type: 'voiceTarget', id: 3, targets: [{ sessions: [5] }, { channel: 0, group: 'admin', links: true, children: true }] },
    expect: ['voiceTarget', { id: 3, targets: [expect.objectContaining({ sessions: [5] }), expect.objectContaining({ channelId: 0, group: 'admin', links: true, children: true })] }],
  },
  { cmd: { type: 'tokens', tokens: ['a', 'b'] }, expect: ['tokens', { tokens: ['a', 'b'] }] },
  { cmd: { type: 'permissionQuery', channel: 2 }, expect: ['permissionQuery', { channelId: 2 }] },
  { cmd: { type: 'aclGet', channel: 2 }, expect: ['aclGet', { channelId: 2 }] },
  {
    cmd: {
      type: 'aclSet',
      channel: 2,
      inheritAcls: false,
      groups: [{ name: 'g', inherited: false, inherit: true, inheritable: true, add: [1], remove: [2], inheritedMembers: [] }],
      acls: [{ applyHere: true, applySubs: false, inherited: false, group: '~in', grant: Perm.Speak | Perm.Kick, deny: Perm.Enter }],
    },
    expect: ['aclSet', { channelId: 2, inheritAcls: false, groups: [expect.objectContaining({ name: 'g', add: [1], remove: [2] })], acls: [expect.objectContaining({ group: '~in', grant: BigInt(Perm.Speak | Perm.Kick), deny: BigInt(Perm.Enter) })] }],
  },
  { cmd: { type: 'queryUsers', ids: [1], names: ['bob'] }, expect: ['queryUsers', { ids: [1], names: ['bob'] }] },
  { cmd: { type: 'kick', session: 5, reason: 'r', ban: true, banDurationS: 60 }, expect: ['kick', { session: 5, reason: 'r', ban: true, banDurationS: 60 }] },
  { cmd: { type: 'banListGet' }, expect: ['banListGet', {}] },
  {
    cmd: { type: 'banListSet', bans: [{ address: '10.0.0.1', maskBits: 32, name: 'n', reason: 'r', start: 5000, durationS: 0, fingerprint: 'ab' }] },
    expect: ['banListSet', { bans: [expect.objectContaining({ address: new Uint8Array([10, 0, 0, 1]), maskBits: 32, startUnix: 5n, fingerprint: 'ab' })] }],
  },
  { cmd: { type: 'register' }, expect: ['register', { session: 0 }] },
  { cmd: { type: 'userListGet' }, expect: ['userListGet', {}] },
  { cmd: { type: 'userListUpdate', userId: 4, remove: true }, expect: ['userListUpdate', { userId: 4, remove: true }] },
  { cmd: { type: 'keyLinkCreate' }, expect: ['keyLinkCreate', {}] },
  { cmd: { type: 'keyList', userId: 9 }, expect: ['keyList', { userId: 9 }] },
  { cmd: { type: 'keyRemove', fingerprint: 'ff' }, expect: ['keyRemove', { fingerprint: 'ff' }] },
  { cmd: { type: 'userStatsGet', session: 3, statsOnly: true }, expect: ['userStatsGet', { session: 3, statsOnly: true }] },
  { cmd: { type: 'pluginData', receivers: [2, 3], dataId: 'pos', data: new Uint8Array([9]) }, expect: ['pluginData', { receivers: [2, 3], dataId: 'pos', data: new Uint8Array([9]) }] },
  {
    cmd: { type: 'screenShareStart', codec: 'vp09.00.10.08', width: 1280, height: 720, framerate: 30, hasAudio: true, audioChannels: 2 },
    expect: ['screenShareStart', { codec: 'vp09.00.10.08', codedWidth: 1280, codedHeight: 720, framerate: 30, hasAudio: true, audioChannels: 2 }],
  },
  { cmd: { type: 'screenShareUpdate', hasAudio: false }, expect: ['screenShareUpdate', { hasAudio: false }] },
  { cmd: { type: 'screenShareStop' }, expect: ['screenShareStop', {}] },
  { cmd: { type: 'screenShareWatch', session: 4, watch: true }, expect: ['screenShareWatch', { session: 4, watch: true }] },
  {
    cmd: { type: 'cameraStart', codec: 'vp09.00.21.08', width: 1280, height: 720, framerate: 30, layers: [{ width: 1280, height: 720, bitrate: 1_000_000 }, { width: 640, height: 360, bitrate: 300_000 }], temporalLayers: 2 },
    expect: [
      'cameraStart',
      {
        codec: 'vp09.00.21.08',
        codedWidth: 1280,
        codedHeight: 720,
        framerate: 30,
        layers: [expect.objectContaining({ width: 1280, height: 720, bitrate: 1_000_000, transcoded: false }), expect.objectContaining({ width: 640, height: 360, bitrate: 300_000, transcoded: false })],
        temporalLayers: 2,
      },
    ],
  },
  { cmd: { type: 'cameraStop' }, expect: ['cameraStop', {}] },
  {
    cmd: { type: 'cameraWatch', subscriptions: [{ session: 4, watch: true, cap: { maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 } }, { session: 5, watch: false }] },
    expect: ['cameraWatch', { subscriptions: [expect.objectContaining({ session: 4, watch: true, cap: expect.objectContaining({ maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 }) }), expect.objectContaining({ session: 5, watch: false })] }],
  },
  {
    cmd: { type: 'serverConfigSet', changes: { serverName: 'Den', maxUsers: 7, registeredOnly: false, welcomeText: '' }, reset: ['maxBandwidth'] },
    expect: ['serverConfigSet', { serverName: 'Den', maxUsers: 7, registeredOnly: false, welcomeText: '', resetFields: ['max_bandwidth'] }],
  },
  { cmd: { type: 'serverStatusGet' }, expect: ['serverStatusGet', {}] },
]

describe('ClientCommand -> ClientMessage', () => {
  it('covers every command type', () => {
    expect(COMMANDS.map((c) => c.cmd.type).sort()).toEqual([...COMMAND_TYPES].sort())
  })

  it.each(COMMANDS.map((c) => [c.cmd.type, c] as const))('%s survives the wire', (_t, c) => {
    const m = wire(c.cmd)
    expect(m.msg.case).toBe(c.expect[0])
    expect(m.msg.value).toMatchObject(c.expect[1])
  })

  it('maps every ServerConfigChanges field, and reset names to the protocol field names', () => {
    const changes = {
      serverName: 'n',
      maxUsers: 1,
      registeredOnly: true,
      maxBandwidth: 8000,
      allowRecording: false,
      screenShareEnabled: false,
      cameraEnabled: true,
      textMessageLength: 2,
      maxAttachmentBytes: 3,
      maxAvatarBytes: 4,
      messageLimit: 0,
      messageBurst: 5,
      channelNestingLimit: 6,
      maxRegisteredUsers: 7,
      welcomeText: 'w',
    } satisfies Required<ServerConfigChanges>
    const m = wire({ type: 'serverConfigSet', changes })
    if (m.msg.case !== 'serverConfigSet') throw new Error()
    const { resetFields, ...value } = m.msg.value
    expect(value).toMatchObject(changes)
    expect(resetFields).toEqual([])
    const all = Object.keys(changes) as ServerConfigField[]
    const r = wire({ type: 'serverConfigSet', changes: {}, reset: [...all, 'maxUsers'] })
    if (r.msg.case !== 'serverConfigSet') throw new Error()
    expect(r.msg.value.resetFields).toEqual([
      'server_name', 'max_users', 'registered_only', 'max_bandwidth', 'allow_recording', 'screen_share_enabled',
      'camera_enabled', 'text_message_length', 'max_attachment_bytes', 'max_avatar_bytes', 'message_limit', 'message_burst',
      'channel_nesting_limit', 'max_registered_users', 'welcome_text',
    ])
    // Unset changes stay unset on the wire (unchanged, not zero).
    expect(r.msg.value.maxUsers).toBeUndefined()
    expect(r.msg.value.welcomeText).toBeUndefined()
    expect(r.msg.value.registeredOnly).toBeUndefined()
  })

  it('names camera_enabled as the protocol does', () => {
    expect(SERVER_CONFIG_FIELDS.cameraEnabled).toBe('camera_enabled')
    const m = wire({ type: 'serverConfigSet', changes: { cameraEnabled: false } })
    if (m.msg.case !== 'serverConfigSet') throw new Error()
    expect(m.msg.value.cameraEnabled).toBe(false)
    expect(m.msg.value.screenShareEnabled).toBeUndefined()
  })

  it('cameraStart without layers or temporal layers sends none', () => {
    const m = wire({ type: 'cameraStart', codec: 'vp09.00.10.08', width: 640, height: 360, framerate: 15 })
    if (m.msg.case !== 'cameraStart') throw new Error()
    expect(m.msg.value.layers).toEqual([])
    expect(m.msg.value.temporalLayers).toBe(0)
  })

  it('cameraWatch sends a cap only with watch, and none when absent', () => {
    const m = wire({
      type: 'cameraWatch',
      subscriptions: [
        { session: 1, watch: false, cap: { maxShortSide: 180, maxFps: 8, maxBitrate: 150_000 } },
        { session: 2, watch: true },
        { session: 3, watch: true, cap: { maxShortSide: 0, maxFps: 0, maxBitrate: 0 } },
      ],
    })
    if (m.msg.case !== 'cameraWatch') throw new Error()
    const [a, b, c] = m.msg.value.subscriptions
    expect(a).toMatchObject({ session: 1, watch: false })
    expect(a!.cap).toBeUndefined()
    expect(b).toMatchObject({ session: 2, watch: true })
    expect(b!.cap).toBeUndefined()
    // An all-zero cap (no limit) is still a cap: it replaces the previous one.
    expect(c!.cap).toMatchObject({ maxShortSide: 0, maxFps: 0, maxBitrate: 0 })
  })

  it('leaves unset optional fields unset', () => {
    const m = wire({ type: 'userState', selfDeaf: true })
    if (m.msg.case !== 'userState') throw new Error()
    expect(m.msg.value.selfDeaf).toBe(true)
    expect(m.msg.value.selfMute).toBeUndefined()
    expect(m.msg.value.channelId).toBeUndefined()
  })
})

describe('ServerMessage -> ServerEvent', () => {
  const cases: [MessageInitShape<typeof ServerMessageSchema>, unknown][] = [
    [{ msg: { case: 'serverConfig', value: { serverName: 's', maxBandwidth: 72000 } } }, { kind: 'config', config: expect.objectContaining({ serverName: 's', maxBandwidth: 72000 }) }],
    // Re-sent after ServerConfigSet: the new welcome text (even '') and who changed it.
    [
      { msg: { case: 'serverConfig', value: { serverName: 't', welcomeText: '', actor: 4 } } },
      { kind: 'config', config: expect.objectContaining({ serverName: 't' }), welcomeText: '', actor: 4 },
    ],
    [
      { stateVersion: 12n, msg: { case: 'channelState', value: { channelId: 3, name: 'x', linksAdd: [1], actor: 2, canEnter: false } } },
      { kind: 'channelState', version: 12, actor: 2, channel: { id: 3, name: 'x', linksAdd: [1], canEnter: false } },
    ],
    [{ stateVersion: 13n, msg: { case: 'channelRemoved', value: { channelId: 3, actor: 2 } } }, { kind: 'channelRemoved', id: 3, actor: 2, version: 13 }],
    [
      { stateVersion: 14n, msg: { case: 'userState', value: { session: 5, selfMute: true, listeningRemove: [1], avatarHash: h(2) } } },
      { kind: 'userState', version: 14, actor: 0, user: { session: 5, selfMute: true, listeningRemove: [1], avatarHash: h(2) } },
    ],
    [
      { stateVersion: 15n, msg: { case: 'userRemoved', value: { session: 5, reason: RemoveReason.KICKED, actor: 1, message: 'bye' } } },
      { kind: 'userRemoved', session: 5, reason: 'kicked', actor: 1, message: 'bye', version: 15 },
    ],
    [
      { msg: { case: 'text', value: { actor: 2, channelIds: [1], message: 'hi', attachments: [h(3)] } } },
      { kind: 'text', message: { actor: 2, sessions: [], channels: [1], trees: [], message: 'hi', attachments: [h(3)] } },
    ],
    [{ msg: { case: 'permission', value: { channelId: 1, permissions: 0x8000000n | 0xfn, flush: true } } }, { kind: 'permission', channel: 1, permissions: 0x800000f, flush: true }],
    [
      { msg: { case: 'acl', value: { channelId: 1, inheritAcls: true, groups: [{ name: 'admin', add: [1] }], acls: [{ applyHere: true, userId: 3, grant: 0x1n }] } } },
      { kind: 'acl', acl: { channel: 1, inheritAcls: true, groups: [expect.objectContaining({ name: 'admin', add: [1] })], acls: [{ applyHere: true, applySubs: false, inherited: false, userId: 3, grant: 1, deny: 0 }] } },
    ],
    [{ msg: { case: 'queryUsers', value: { ids: [1], names: ['a'] } } }, { kind: 'queryUsers', ids: [1], names: ['a'] }],
    [
      { msg: { case: 'banList', value: { bans: [{ address: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 1, 2, 3, 4]), maskBits: 128, name: 'n', startUnix: 10n, bannedBy: 'mod' }] } } },
      { kind: 'banList', bans: [{ address: '1.2.3.4', maskBits: 128, name: 'n', reason: '', start: 10000, durationS: 0, bannedBy: 'mod' }] },
    ],
    [
      { msg: { case: 'userList', value: { users: [{ userId: 1, name: 'a', lastSeenUnix: 2n, lastChannel: 3, keyCount: 1 }, { userId: 2, name: 'b' }] } } },
      { kind: 'userList', users: [{ userId: 1, name: 'a', lastSeen: 2000, lastChannel: 3, keyCount: 1 }, { userId: 2, name: 'b', lastChannel: 0, keyCount: 0 }] },
    ],
    [
      { msg: { case: 'userStats', value: { session: 4, fingerprint: 'ab', fromClient: { dgramRecv: 3, rttMs: 1.5 }, fromServer: { dgramLost: 2 }, registered: true, transport: 2 } } },
      { kind: 'userStats', stats: expect.objectContaining({ session: 4, fingerprint: 'ab', registered: true, transport: 'relay', fromClient: expect.objectContaining({ dgramRecv: 3, rttMs: 1.5 }), fromServer: { dgramRecv: 0, dgramLost: 2, quicRttUs: 0 } }) },
    ],
    [{ msg: { case: 'pluginData', value: { sender: 3, dataId: 'x', data: new Uint8Array([1]) } } }, { kind: 'pluginData', data: { sender: 3, dataId: 'x', data: new Uint8Array([1]) } }],
    [{ msg: { case: 'keyLinkCode', value: { code: 'ABC', expiresUnix: 100n } } }, { kind: 'keyLinkCode', code: { code: 'ABC', expiresAt: 100000 } }],
    [{ msg: { case: 'keys', value: { fingerprints: ['a', 'b'] } } }, { kind: 'keys', fingerprints: ['a', 'b'] }],
    [{ msg: { case: 'screenShareStarted', value: { shareId: 7 } } }, { kind: 'screenShareStarted', shareId: 7 }],
    [{ msg: { case: 'cameraStarted', value: { shareId: 9 } } }, { kind: 'cameraStarted', shareId: 9 }],
    [{ msg: { case: 'keyframeRequest', value: { shareId: 7, layer: 1 } } }, { kind: 'keyframeRequest', shareId: 7, layer: 1 }],
  ]

  it.each(cases.map((c) => [c[0].msg!.case!, c] as const))('%s', (_n, [init, want]) => {
    expect(serverEvent(server(init))).toEqual(want)
  })

  it('covers every ServerMessage case (engine-owned ones map to null)', () => {
    const oneof = ServerMessageSchema.oneofs.find((o) => o.name === 'msg')!
    const mapped = new Set(cases.map((c) => c[0].msg!.case))
    // serverStatus is a reply only (ServerStatusGet resolves with it).
    const own = ['serverHello', 'reject', 'serverSync', 'pong', 'result', 'senderKey', 'keyRequest', 'serverStatus']
    for (const f of oneof.fields) {
      if (own.includes(f.localName)) {
        expect(serverEvent(server({ msg: { case: f.localName, value: {} } as never }))).toBeNull()
      } else expect(mapped.has(f.localName as never), f.localName).toBe(true)
    }
  })

  it('builds the sync event with full channels and users', () => {
    const ev = syncEvent({
      info: { name: '', version: '', protocol: 1, url: '', certHashes: [], passwordRequired: false, maxUsers: 0 },
      config: server({ msg: { case: 'serverConfig', value: { serverName: 'S', suggestPositional: true } } }).msg.value as never,
      channels: [
        server({ msg: { case: 'channelState', value: { channelId: 0, name: 'Root' } } }).msg.value as never,
        server({ msg: { case: 'channelState', value: { channelId: 1, parent: 0, name: 'L', links: [2] } } }).msg.value as never,
      ],
      users: [server({ msg: { case: 'userState', value: { session: 7, name: 'me', channelId: 1, listening: [2] } } }).msg.value as never],
      sync: server({ msg: { case: 'serverSync', value: { session: 7, welcomeText: 'hi', rootPermissions: 0x10000n } } }).msg.value as never,
      stateVersion: 9n,
      attempt: 1,
      reconnect: false,
      serverId: new Uint8Array(16),
    })
    expect(ev).toMatchObject({ kind: 'sync', session: 7, welcomeText: 'hi', rootPermissions: Perm.Kick, version: 9 })
    expect(ev.config.suggestPositional).toBe(true)
    expect(ev.channels[0]).toEqual({ id: 0, parent: null, name: 'Root', position: 0, temporary: false, maxUsers: 0, links: [], canEnter: true, enterRestricted: false })
    expect(ev.channels[1]).toMatchObject({ id: 1, parent: 0, links: [2] })
    expect(ev.users[0]).toEqual({
      session: 7, name: 'me', channel: 1, mute: false, deaf: false, suppress: false, selfMute: false, selfDeaf: false,
      prioritySpeaker: false, recording: false, screenShare: null, camera: null, listening: [2],
    })
  })

  it('reads a camera in the snapshot, the join and a delta; share_id 0 ends it', () => {
    const cam = { shareId: 11, codec: 'vp09.00.21.08', width: 1280, height: 720, framerate: 30, layers: [{ width: 1280, height: 720, bitrate: 900_000 }, { width: 320, height: 180, bitrate: 100_000, transcoded: true }], temporalLayers: 2 }
    const us = (camera?: typeof cam | { shareId: 0 }) => server({ msg: { case: 'userState', value: { session: 8, name: 'm', channelId: 1, ...(camera ? { camera } : {}) } } }).msg.value as never
    const want = {
      shareId: 11, codec: 'vp09.00.21.08', width: 1280, height: 720, framerate: 30, temporalLayers: 2,
      layers: [{ width: 1280, height: 720, bitrate: 900_000, transcoded: false }, { width: 320, height: 180, bitrate: 100_000, transcoded: true }],
    }
    expect(userFull(us(cam)).camera).toEqual(want)
    expect(userFull(us()).camera).toBeNull()
    expect(userDelta(us(cam)).camera).toEqual(want)
    // A delta without camera leaves it unchanged; share_id 0 says it ended.
    expect('camera' in userDelta(us())).toBe(false)
    expect(userDelta(us({ shareId: 0 })).camera).toBeNull()
    expect(serverEvent(server({ msg: { case: 'userState', value: { session: 8, camera: { shareId: 0 } } } }))).toMatchObject({ kind: 'userState', user: { session: 8, camera: null } })
  })

  it('cameraInfo: one layer when none are listed, temporal layers clamped to 1..3', () => {
    const info = (o: object) => {
      const m = server({ msg: { case: 'userState', value: { session: 1, camera: { shareId: 3, codec: 'c', width: 640, height: 360, framerate: 15, ...o } } } })
      if (m.msg.case !== 'userState' || !m.msg.value.camera) throw new Error()
      return cameraInfo(m.msg.value.camera)
    }
    expect(info({})).toEqual({ shareId: 3, codec: 'c', width: 640, height: 360, framerate: 15, layers: [{ width: 640, height: 360, bitrate: 0, transcoded: false }], temporalLayers: 1 })
    expect(info({ temporalLayers: 0 })!.temporalLayers).toBe(1)
    expect(info({ temporalLayers: 2 })!.temporalLayers).toBe(2)
    expect(info({ temporalLayers: 9 })!.temporalLayers).toBe(3)
    expect(cameraInfo({ shareId: 0 } as never)).toBeNull()
  })

  it('cameraConfig: absent means cameras off; present is read whole', () => {
    expect(cameraConfig(undefined)).toEqual({ enabled: false, maxWidth: 0, maxHeight: 0, maxFps: 0, maxBitrate: 0, maxFrameBytes: 0, maxCamerasPerChannel: 0, transcode: false })
    const ev = serverEvent(
      server({ msg: { case: 'serverConfig', value: { serverName: 's', camera: { enabled: true, maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 1_500_000, maxFrameBytes: 262_144, maxCamerasPerChannel: 16, transcode: true } } } }),
    ) as { config: { camera: unknown } }
    expect(ev.config.camera).toEqual({ enabled: true, maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 1_500_000, maxFrameBytes: 262_144, maxCamerasPerChannel: 16, transcode: true })
    const off = serverEvent(server({ msg: { case: 'serverConfig', value: { serverName: 's' } } })) as { config: { camera: { enabled: boolean } } }
    expect(off.config.camera.enabled).toBe(false)
  })

  it('maxRegisteredUsers: kept when the server sends it (0 too), absent from an older server', () => {
    const cfg = (value: object) => (serverEvent(server({ msg: { case: 'serverConfig', value: { serverName: 's', ...value } } })) as { config: { maxRegisteredUsers?: number } }).config
    expect(cfg({ maxRegisteredUsers: 1000 }).maxRegisteredUsers).toBe(1000)
    expect(cfg({ maxRegisteredUsers: 0 }).maxRegisteredUsers).toBe(0)
    expect('maxRegisteredUsers' in cfg({})).toBe(false)
  })

  it('keeps UserState.bridged only when true, in the snapshot and the join', () => {
    const us = (bridged: boolean) => server({ msg: { case: 'userState', value: { session: 8, name: 'm', channelId: 1, bridged } } })
    expect(userFull(us(true).msg.value as never).bridged).toBe(true)
    expect('bridged' in userFull(us(false).msg.value as never)).toBe(false)
    expect(serverEvent(us(true))).toMatchObject({ kind: 'userState', user: { session: 8, bridged: true } })
    const plain = serverEvent(us(false)) as { user: object }
    expect('bridged' in plain.user).toBe(false)
  })
})

describe('replies -> CommandResult', () => {
  const ok = (init: MessageInitShape<typeof ServerMessageSchema>) => ({ ok: true as const, reply: server(init) })
  it('maps typed replies and Result payloads', () => {
    expect(commandResult({ type: 'permissionQuery', channel: 1 }, ok({ msg: { case: 'permission', value: { channelId: 1, permissions: 0xen } } }))).toEqual({ ok: true, value: { channel: 1, permissions: 14 } })
    expect(commandResult({ type: 'channelCreate', parent: 0, name: 'x' }, ok({ msg: { case: 'result', value: { channelId: 44 } } }))).toEqual({ ok: true, value: { channel: 44 } })
    expect(commandResult({ type: 'register' }, ok({ msg: { case: 'result', value: { session: 3 } } }))).toEqual({ ok: true, value: { session: 3 } })
    expect(commandResult({ type: 'keyList' }, ok({ msg: { case: 'keys', value: { fingerprints: ['a'] } } }))).toEqual({ ok: true, value: ['a'] })
    expect(commandResult({ type: 'banListGet' }, ok({ msg: { case: 'banList', value: { bans: [] } } }))).toEqual({ ok: true, value: [] })
    expect(commandResult({ type: 'text', message: 'x' }, ok({ msg: { case: 'result', value: { code: Code.OK } } }))).toEqual({ ok: true })
    const cam = { type: 'cameraStart', codec: 'c', width: 640, height: 360, framerate: 15 } as const
    expect(commandResult(cam, ok({ msg: { case: 'cameraStarted', value: { shareId: 12 } } }))).toEqual({ ok: true, value: { shareId: 12 } })
    expect(commandResult(cam, ok({ msg: { case: 'screenShareStarted', value: { shareId: 12 } } }))).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(commandResult({ type: 'cameraStop' }, ok({ msg: { case: 'result', value: { code: Code.OK } } }))).toEqual({ ok: true })
  })
  it('maps ServerStatus, uint64s to numbers and enums to names', () => {
    const r = commandResult(
      { type: 'serverStatusGet' },
      ok({
        msg: {
          case: 'serverStatus',
          value: {
            nowMs: 1_700_000_000_000n,
            sampleIntervalMs: 1000,
            uptimeSecs: 90n,
            version: '1.2.3',
            commit: 'abc',
            overview: { users: 3, maxUsers: 10, sessionsRelay: 1, cameras: 2, cameraViewers: 5, cameraTranscoders: 1, maxCameraTranscoders: 4 },
            load: { cpuPercent: 12.5, cores: 4, load1: -1, heapBytes: 5n, cpuHistory: [1, 2], heapHistory: [3n, 4n], goroutineHistory: [7] },
            network: {
              total: { name: 'total', inRate: 10n, outRate: 20n, inHistory: [1n], outHistory: [2n] },
              kinds: [{ name: 'voice', inRate: 1n }],
              sessions: [{ session: 2, name: 'a', transport: 2, inRate: 9n, rttUs: 1500, channelId: 4, cameraInRate: 60_000n, cameraOutRate: 120_000n }, { session: 3, name: 'b' }],
              uplinkBits: 100n,
            },
            shares: [{ shareId: 1, sharer: 2, channelId: 4, layers: [{ index: 0, width: 640, transcoded: true, viewers: 1 }], viewers: [{ session: 3, layer: -1, target: 0, estimateBits: 9n }], keyframeRequests: 5n }],
            relay: { frames: 8n, audioSendErrors: 1n },
            cameras: [{ shareId: 21, sharer: 3, sharerName: 'b', channelId: 4, width: 640, height: 360, framerate: 15, temporalLayers: 2, layers: [{ index: 0, width: 640, height: 360, bitrate: 500_000, viewers: 1 }], viewers: [{ session: 2, name: 'a', layer: 0, target: 0, maxTemporal: 1, estimateBits: 7n }], keyframeRequests: 3n, ageSecs: 12 }],
            cameraRelay: { frames: 40n, forwarded: 30n, switches: 2n, transcodeFrames: 6n },
            problems: [{ id: 'cpu', severity: 3, title: 't', firstSeenMs: 1n, lastSeenMs: 2n, count: 4n, active: true }, { id: 'x', severity: 0 }],
            log: [{ timeMs: 5n, level: 'WARN', message: 'm', attrs: 'k=v' }],
            logWarnings: 6n,
            logErrors: 7n,
          },
        },
      }),
    )
    if (!r.ok) throw new Error(r.error.message)
    const v = r.value
    expect(v).toMatchObject({ now: 1_700_000_000_000, uptimeSecs: 90, version: '1.2.3', commit: 'abc', logWarnings: 6, logErrors: 7 })
    expect(v.overview).toMatchObject({ users: 3, maxUsers: 10, sessionsRelay: 1, sessionsQuic: 0, cameras: 2, cameraViewers: 5, cameraTranscoders: 1, maxCameraTranscoders: 4 })
    expect(v.load).toMatchObject({ cpuPercent: 12.5, cores: 4, load1: -1, heapBytes: 5, cpuHistory: [1, 2], heapHistory: [3, 4], goroutineHistory: [7] })
    expect(v.network.total).toEqual({ name: 'total', inRate: 10, outRate: 20, inTotal: 0, outTotal: 0, inHistory: [1], outHistory: [2] })
    expect(v.network.kinds[0]).toMatchObject({ name: 'voice', inRate: 1 })
    expect(v.network.carriers).toEqual([])
    expect(v.network.sessions[0]).toMatchObject({ session: 2, transport: 'relay', inRate: 9, rttUs: 1500, channel: 4 })
    expect(v.network.sessions[0]).toMatchObject({ cameraInRate: 60_000, cameraOutRate: 120_000 })
    expect(v.network.sessions[1]).not.toHaveProperty('transport')
    expect(v.network.sessions[1]).toMatchObject({ cameraInRate: 0, cameraOutRate: 0 })
    expect(v.network.uplinkBits).toBe(100)
    expect(v.shares[0]).toMatchObject({ shareId: 1, channel: 4, keyframeRequests: 5, layers: [{ index: 0, width: 640, transcoded: true, viewers: 1 }], viewers: [{ session: 3, layer: -1, estimateBits: 9 }] })
    expect(v.relay).toMatchObject({ frames: 8, audioSendErrors: 1, forwarded: 0 })
    expect(v.cameras).toEqual([
      {
        shareId: 21, sharer: 3, sharerName: 'b', channel: 4, width: 640, height: 360, framerate: 15, hasAudio: false, temporalLayers: 2,
        layers: [{ index: 0, width: 640, height: 360, bitrate: 500_000, transcoded: false, viewers: 1 }],
        viewers: [{ session: 2, name: 'a', layer: 0, target: 0, maxTemporal: 1, estimateBits: 7 }],
        keyframeRequests: 3, ageSecs: 12,
      },
    ])
    expect(v.cameraRelay).toMatchObject({ frames: 40, forwarded: 30, switches: 2, transcodeFrames: 6, invalid: 0, audio: 0 })
    expect(v.problems).toMatchObject([{ id: 'cpu', severity: 'error', firstSeen: 1, lastSeen: 2, count: 4, active: true }, { id: 'x', severity: 'info', active: false }])
    expect(v.log).toEqual([{ time: 5, level: 'WARN', message: 'm', attrs: 'k=v' }])
  })

  it('reads a status without its sub-messages as unknowns', () => {
    const r = commandResult({ type: 'serverStatusGet' }, ok({ msg: { case: 'serverStatus', value: {} } }))
    if (!r.ok) throw new Error(r.error.message)
    expect(r.value.load).toMatchObject({ cpuPercent: -1, load1: -1, load5: -1, load15: -1, rssBytes: 0 })
    expect(r.value.network.total.name).toBe('total')
    expect(r.value.cameras).toEqual([])
    expect(r.value.cameraRelay).toMatchObject({ frames: 0, forwarded: 0, audioSendErrors: 0 })
    expect(r.value.overview).toMatchObject({ cameras: 0, cameraViewers: 0, cameraTranscoders: 0, maxCameraTranscoders: 0 })
  })

  it('passes errors through and flags malformed replies', () => {
    const err = { ok: false as const, error: { code: 'permission-denied' as const, message: 'no', permission: 4, channel: 1 } }
    expect(commandResult({ type: 'aclGet', channel: 1 }, err)).toEqual(err)
    const bad = commandResult({ type: 'aclGet', channel: 1 }, ok({ msg: { case: 'result', value: {} } }))
    expect(bad).toMatchObject({ ok: false, error: { code: 'internal' } })
  })
})

describe('scalars', () => {
  it('converts permission masks', () => {
    expect(permFromWire(0x8000000n | BigInt(Perm.ResetUserContent))).toBe(0x8000000 | Perm.ResetUserContent)
    expect(permFromWire(0xffffffffffn)).toBe(0xffffffff)
  })
  it('round-trips addresses', () => {
    for (const a of ['10.1.2.3', '2001:db8::1', '::', 'fe80::1:2:3:4', '1:2:3:4:5:6:7:8']) {
      expect(addressToText(addressFromText(a))).toBe(a)
    }
    expect(addressFromText('nope').length).toBe(0)
    expect(addressToText(new Uint8Array(0))).toBeUndefined()
  })
})
