// The fake engine's answer to serverStatusGet: a plausible, slowly varying
// ServerStatus built from the fake's real users and channels. Pure and
// deterministic: sample k (one per call) gives the same numbers every time,
// and each history is the last 60 samples, so every call moves the charts
// one step, as the real server's once-a-second samples do.

import type {
  CameraInfo,
  Channel,
  ChannelId,
  ServerLogLine,
  ServerProblem,
  ServerStatus,
  ServerStatusSession,
  ServerStatusShare,
  ScreenShareInfo,
  ServerTraffic,
  SessionTransport,
  User,
} from './domain'

const HISTORY = 60
const MiB = 1024 * 1024
const GiB = 1024 * MiB

/** A smooth, deterministic wobble in [0, 1] for sample k (seeded by phase). */
function wave(k: number, phase: number, period = 23): number {
  return 0.5 + 0.3 * Math.sin((k + phase) / (period / (2 * Math.PI))) + 0.2 * Math.sin((k * 1.7 + phase * 3) / 7)
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** The last HISTORY samples of f, oldest first, ending at k. */
function history(k: number, f: (i: number) => number): number[] {
  const out: number[] = []
  for (let i = Math.max(0, k - HISTORY + 1); i <= k; i++) out.push(f(i))
  return out
}

/** Bytes moved up to sample k at a rate f(i) per second (a rough integral). */
const total = (k: number, base: number, f: (i: number) => number) => Math.round(base + f(k) * (k + 3600))

function trafficOf(name: string, k: number, inRate: (i: number) => number, outRate: (i: number) => number, base: number): ServerTraffic {
  return {
    name,
    inRate: Math.round(inRate(k)),
    outRate: Math.round(outRate(k)),
    inTotal: total(k, base, inRate),
    outTotal: total(k, base * 2.4, outRate),
    inHistory: history(k, (i) => Math.round(inRate(i))),
    outHistory: history(k, (i) => Math.round(outRate(i))),
  }
}

export interface FakeStatusInput {
  /** The sample index (calls so far). */
  k: number
  now: number
  users: Iterable<User>
  channels: ReadonlyMap<ChannelId, Channel>
  maxUsers: number
}

export function fakeServerStatus({ k, now, users: userIter, channels, maxUsers }: FakeStatusInput): ServerStatus {
  const users = [...userIter]
  const sharers = users.filter((u) => u.screenShare)
  const shareFactor = sharers.length
  const cameraUsers = users.filter((u) => u.camera)

  // Per-kind rates, bytes/s (in = to the server, out = from it).
  const voiceIn = (i: number) => 3200 * users.length * (0.4 + 0.6 * wave(i, 1))
  const voiceOut = (i: number) => voiceIn(i) * Math.max(1, users.length - 1) * 0.6
  const videoIn = (i: number) => (shareFactor ? 180_000 * shareFactor * (0.6 + 0.4 * wave(i, 5, 31)) : 0)
  const videoOut = (i: number) => videoIn(i) * 2.2
  const audioIn = (i: number) => 8000 * sharers.filter((u) => u.screenShare?.hasAudio).length * (0.8 + 0.2 * wave(i, 9))
  const audioOut = (i: number) => audioIn(i) * 2
  const camIn = (i: number) => (cameraUsers.length ? 60_000 * cameraUsers.length * (0.7 + 0.3 * wave(i, 25, 29)) : 0)
  const camOut = (i: number) => camIn(i) * 2.6
  const controlIn = (i: number) => 400 + 300 * wave(i, 13, 11)
  const controlOut = (i: number) => 900 + 700 * wave(i, 17, 13)
  // Blobs: a picture now and then.
  const blobsIn = (i: number) => (i % 17 < 3 ? 60_000 * wave(i, 21) : 0)
  const blobsOut = (i: number) => (i % 17 < 4 ? 140_000 * wave(i, 23) : 0)
  const sum = (...fs: ((i: number) => number)[]) => (i: number) => fs.reduce((a, f) => a + f(i), 0)

  const kinds = [
    trafficOf('voice', k, voiceIn, voiceOut, 40 * MiB),
    trafficOf('share-video', k, videoIn, videoOut, 900 * MiB),
    trafficOf('share-audio', k, audioIn, audioOut, 30 * MiB),
    trafficOf('camera-video', k, camIn, camOut, 260 * MiB),
    trafficOf('control', k, controlIn, controlOut, 3 * MiB),
    trafficOf('blobs', k, blobsIn, blobsOut, 120 * MiB),
  ]
  const allIn = sum(voiceIn, videoIn, audioIn, camIn, controlIn, blobsIn)
  const allOut = sum(voiceOut, videoOut, audioOut, camOut, controlOut, blobsOut)
  const totalTraffic = trafficOf('total', k, allIn, allOut, 1100 * MiB)
  const carriers = [
    trafficOf('datagrams', k, sum(voiceIn, audioIn), sum(voiceOut, audioOut), 70 * MiB),
    trafficOf('streams', k, sum(videoIn, camIn, controlIn, blobsIn), sum(videoOut, camOut, controlOut, blobsOut), 1030 * MiB),
  ]

  const sessions: ServerStatusSession[] = users.map((u, idx) => {
    const sharing = !!u.screenShare
    const vIn = Math.round(3200 * (0.3 + 0.7 * wave(k, idx * 7 + 2)))
    const vOut = Math.round(vIn * Math.max(1, users.length - 1) * 0.5)
    const sIn = sharing ? Math.round(180_000 * (0.6 + 0.4 * wave(k, idx * 3, 31))) : 0
    const sOut = !sharing && sharers.some((s) => s.channel === u.channel) ? Math.round(150_000 * (0.5 + 0.5 * wave(k, idx * 5, 29))) : 0
    const cIn = u.camera ? Math.round(60_000 * (0.7 + 0.3 * wave(k, idx * 3 + 1, 29))) : 0
    const cOut = Math.round(50_000 * cameraUsers.filter((c) => c.session !== u.session && c.channel === u.channel).length * (0.6 + 0.4 * wave(k, idx * 5 + 2, 27)))
    const ctlIn = Math.round(80 + 60 * wave(k, idx))
    const ctlOut = Math.round(150 + 90 * wave(k, idx + 4))
    const transport: SessionTransport = u.bridged ? 'classic' : u.session === 4 ? 'relay' : 'quic'
    return {
      session: u.session,
      name: u.name,
      transport,
      inRate: vIn + sIn + cIn + ctlIn,
      outRate: vOut + sOut + cOut + ctlOut,
      voiceInRate: vIn,
      voiceOutRate: vOut,
      shareInRate: sIn,
      shareOutRate: sOut,
      cameraInRate: cIn,
      cameraOutRate: cOut,
      inTotal: Math.round((vIn + sIn + cIn + ctlIn) * (600 + k) * (1 + idx * 0.2)),
      outTotal: Math.round((vOut + sOut + cOut + ctlOut) * (600 + k) * (1 + idx * 0.2)),
      dropped: transport === 'relay' && k % 5 === 0 ? 2 + (k % 3) : 0,
      rttUs: transport === 'classic' ? 0 : Math.round((transport === 'relay' ? 62_000 : 14_000 + idx * 3_000) * (0.85 + 0.3 * wave(k, idx * 11))),
      onlineSecs: 600 + idx * 420 + k,
      channel: u.channel,
    }
  })
  sessions.sort((a, b) => b.inRate + b.outRate - (a.inRate + a.outRate))

  const shares: ServerStatusShare[] = sharers.map((u, idx) => statusVideo(u, u.screenShare!, (info) => info.hasAudio, idx, users, k, 2_500_000))
  const cameras: ServerStatusShare[] = cameraUsers.map((u, idx) => statusVideo(u, u.camera!, () => false, idx + 1, users, k, 700_000))
  const cameraViewers = cameras.reduce((a, c) => a + c.viewers.length, 0)

  const cores = 8
  const cpu = (i: number) => Math.round(clamp01(0.06 + 0.1 * wave(i, 3, 19) + 0.03 * shareFactor * wave(i, 8)) * 1000) / 10
  const heap = (i: number) => Math.round((38 + 14 * wave(i, 6, 37)) * MiB)
  const goroutines = (i: number) => Math.round(120 + users.length * 9 + 25 * wave(i, 4, 17))
  const queue = Math.round(6 * wave(k, 12, 9))

  const problems = fakeProblems(k, now)
  const log = fakeLog(k, now)

  return {
    now,
    sampleIntervalMs: 1000,
    uptimeSecs: 3 * 86_400 + 4 * 3600 + 17 * 60 + k,
    version: '0.9.0-fake',
    commit: 'f4ke5ha',
    overview: {
      users: users.length,
      maxUsers,
      channels: channels.size,
      shares: shares.length,
      shareViewers: shares.reduce((a, s) => a + s.viewers.length, 0),
      // One transcoder per share, up to the cap (the fake's shares carry no transcoded layer).
      transcoders: Math.min(2, shares.length),
      maxTranscoders: 2,
      cameras: cameras.length,
      cameraViewers,
      // Camera transcoders: one per camera with a transcoded layer, up to the cap.
      cameraTranscoders: Math.min(4, cameras.filter((c) => c.layers.some((l) => l.transcoded)).length),
      maxCameraTranscoders: 4,
      sessionsQuic: sessions.filter((s) => s.transport === 'quic').length,
      sessionsRelay: sessions.filter((s) => s.transport === 'relay').length,
      sessionsClassic: sessions.filter((s) => s.transport === 'classic').length,
    },
    load: {
      cpuPercent: cpu(k),
      cores,
      load1: Math.round((0.6 + 1.2 * wave(k, 2, 41)) * 100) / 100,
      load5: Math.round((0.7 + 0.8 * wave(k / 5, 2, 41)) * 100) / 100,
      load15: Math.round((0.8 + 0.4 * wave(k / 15, 2, 41)) * 100) / 100,
      heapBytes: heap(k),
      runtimeBytes: 96 * MiB,
      rssBytes: Math.round(heap(k) * 1.9 + 40 * MiB),
      systemMemoryBytes: 16 * GiB,
      goroutines: goroutines(k),
      gcCycles: 1800 + Math.floor(k / 2),
      gcPauseMaxUs: Math.round(80 + 240 * wave(k, 15)),
      gcPauseP99Us: 410,
      actorQueue: queue,
      actorQueueCap: 1024,
      diskFreeBytes: Math.round((41.5 - k * 0.0001) * GiB),
      diskTotalBytes: 64 * GiB,
      cpuHistory: history(k, cpu),
      heapHistory: history(k, heap),
      goroutineHistory: history(k, goroutines),
    },
    network: { total: totalTraffic, kinds, carriers, sessions, uplinkBits: 100_000_000 },
    shares,
    relay: {
      frames: 182_000 + k * 60,
      forwarded: 401_000 + k * 130,
      invalid: 2,
      overBandwidth: 37 + Math.floor(k / 11),
      wrongShare: 0,
      superseded: 12,
      congested: 9 + Math.floor(k / 13),
      stepsDown: 14 + Math.floor(k / 17),
      stepsUp: 11 + Math.floor(k / 19),
      switches: 25 + Math.floor(k / 9),
      transcodeStarts: 3,
      transcodeFrames: 52_000 + k * 15,
      transcodeInvalid: 0,
      audio: 96_000 + k * 50,
      audioForwarded: 190_000 + k * 100,
      audioDropped: 41 + Math.floor(k / 23),
      audioSendErrors: 1,
    },
    cameras,
    cameraRelay: {
      frames: 64_000 + k * 30 * Math.max(1, cameras.length),
      forwarded: 120_000 + k * 60 * Math.max(1, cameraViewers),
      invalid: 0,
      overBandwidth: 5 + Math.floor(k / 29),
      wrongShare: 0,
      superseded: 3,
      congested: 2 + Math.floor(k / 31),
      stepsDown: 6 + Math.floor(k / 23),
      stepsUp: 5 + Math.floor(k / 27),
      switches: 9 + Math.floor(k / 15),
      transcodeStarts: 1,
      transcodeFrames: 18_000 + k * 10,
      transcodeInvalid: 0,
      audio: 0,
      audioForwarded: 0,
      audioDropped: 0,
      audioSendErrors: 0,
    },
    problems,
    log,
    logWarnings: 23 + Math.floor(k / 10),
    logErrors: 4,
  }
}

/** One live screen share or camera: its layers, and its viewers (everyone else in the channel). */
function statusVideo<I extends ScreenShareInfo | CameraInfo>(
  u: User,
  info: I,
  hasAudio: (info: I) => boolean,
  idx: number,
  users: readonly User[],
  k: number,
  topBits: number,
): ServerStatusShare {
  const watchers = users.filter((v) => v.session !== u.session && v.channel === u.channel)
  const layerCount = info.layers.length || 1
  const viewers = watchers.map((v, j) => {
    const layer = Math.min(layerCount - 1, (j + idx) % layerCount)
    const switching = (k + j) % 9 === 0 && layerCount > 1
    return {
      session: v.session,
      name: v.name,
      layer,
      target: switching ? (layer + 1) % layerCount : layer,
      maxTemporal: Math.max(0, Math.min(info.temporalLayers, 3) - 1 - (j % 2)),
      estimateBits: Math.round((layer === 0 ? topBits : topBits * 0.36) * (0.7 + 0.5 * wave(k, j * 13 + idx))),
    }
  })
  const layers = (info.layers.length ? info.layers : [{ width: info.width, height: info.height, bitrate: topBits * 0.8, transcoded: false }]).map((l, i) => ({
    index: i,
    width: l.width,
    height: l.height,
    bitrate: l.bitrate,
    transcoded: l.transcoded,
    viewers: viewers.filter((v) => v.layer === i).length,
  }))
  return {
    shareId: info.shareId,
    sharer: u.session,
    sharerName: u.name,
    channel: u.channel,
    width: info.width,
    height: info.height,
    framerate: info.framerate,
    hasAudio: hasAudio(info),
    temporalLayers: info.temporalLayers,
    layers,
    viewers,
    keyframeRequests: 3 + idx * 4 + Math.floor(k / 7),
    ageSecs: 240 + idx * 95 + k,
  }
}

function fakeProblems(k: number, now: number): ServerProblem[] {
  const min = 60_000
  return [
    {
      id: 'relay-drops',
      severity: 'error',
      title: 'Voice frames dropped for a relay session',
      detail: `Carol’s WebSocket relay queue overflowed ${2 + (k % 3)} times in the last minute; she hears gaps.`,
      advice: 'The relay carries voice over TCP: ask her to allow UDP/QUIC (port 8443) or move to a better network.',
      firstSeen: now - 14 * min,
      lastSeen: now - 2000,
      count: 31 + Math.floor(k / 5),
      active: true,
    },
    {
      id: 'cert-expiry',
      severity: 'warning',
      title: 'TLS certificate expires in 9 days',
      detail: 'The certificate for this server ends on the 6th; browsers will refuse WebTransport after that.',
      advice: 'Renew it (or let the ACME client do it) and restart, or send SIGHUP to reload it.',
      firstSeen: now - 3 * 86_400_000,
      lastSeen: now - 5000,
      count: 1,
      active: true,
    },
    {
      id: 'uplink',
      severity: 'warning',
      title: 'Uplink above 80 % for a while',
      detail: 'Screen sharing pushed the server’s upload to 84 Mbit/s of 100 for 40 s.',
      advice: 'Lower the share bitrate limit or let slow viewers take the transcoded layer.',
      firstSeen: now - 40 * min,
      lastSeen: now - 25 * min,
      count: 3,
      active: false,
    },
    {
      id: 'transcoder-cap',
      severity: 'info',
      title: 'Transcoders at their cap',
      detail: '2 of 2 transcoders are running; a new share gets no low layer.',
      advice: 'Raise -max-transcoders if the CPU has room.',
      firstSeen: now - 9 * min,
      lastSeen: now - 1000,
      count: 2,
      active: true,
    },
  ]
}

function fakeLog(k: number, now: number): ServerLogLine[] {
  const lines: ServerLogLine[] = [
    { time: now - 50 * 60_000, level: 'WARN', message: 'acme: renewal attempt failed, retrying', attrs: 'domain=neo.example.org err="rate limited"' },
    { time: now - 26 * 60_000, level: 'WARN', message: 'uplink saturated', attrs: 'used_bits=84000000 uplink_bits=100000000' },
    { time: now - 11 * 60_000, level: 'ERROR', message: 'transcoder exited', attrs: 'share=2 code=1 stderr="decode error"' },
    { time: now - 3 * 60_000, level: 'WARN', message: 'relay queue full, voice frame dropped', attrs: 'session=4 name=Carol queued=256' },
  ]
  // A fresh line every few polls, so the log moves too.
  if (k % 4 === 3) lines.push({ time: now - 1500, level: 'WARN', message: 'slow consumer', attrs: `session=4 lag_ms=${300 + (k % 7) * 40}` })
  return lines
}
