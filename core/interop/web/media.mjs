// A real browser and core/neo-client exchange media through the server under
// test, over both transport pairings (browser on QUIC with Rust on the relay,
// then the other way round):
//
//   1. encrypted voice both ways, decrypted and decoded, the server seeing
//      only ciphertext;
//   2. mute and permissions: a self-muted Rust peer is not heard and is heard
//      again after unmuting; a Rust peer without Mute rights is refused;
//   3. screen shares with audio, both ways at once: the Rust share (the real
//      VP9 fixtures and Opus packets) drawn and heard by the browser, the
//      browser's share (its own encoder) received by the Rust peer with its
//      share audio; keyframes on a new watch; share audio switched off and on;
//   4. recovery: the server restarts (MEDIA_RESTARTS times, default 3) while
//      both shares run: both come back, both sides see and hear them again.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from '../../../web/integration/e2ee-checks.mjs'
import { Harness, parseArgs, RUN, serverCtl, sleep, within } from '../../../web/integration/harness.mjs'
import { SIGNATURES } from '../../../web/integration/wav.mjs'
import { encodeTone, measureCapture } from './audio.mjs'

const args = { ...parseArgs(), voices: ['alice'] }
const expectedTransport = { quic: 1, relay: 2 }
const RESTARTS = Number(process.env.MEDIA_RESTARTS ?? 3)
const TONE_HZ = 440
const POINTS = [
  [0.2, 0.2],
  [0.5, 0.5],
  [0.8, 0.8],
  [0.3, 0.7],
  [0.7, 0.3],
]

async function until(f, ms = 15000, every = 200) {
  const deadline = Date.now() + ms
  let last
  for (;;) {
    last = await f()
    if (last || Date.now() > deadline) return last
    await sleep(every)
  }
}

/** The Rust peer: commands on stdin, one line per event on stdout. */
function launchPeer(path, address, name, transport, packetFile) {
  const child = spawn(path, [address, name, transport, packetFile], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  const seen = {
    connected: [], // { session, transport }, one per (re)connection
    voice: {}, // sender -> count
    opus: {}, // sender -> hex packets
    shareAudio: {}, // sender -> count
    frames: [], // { sender, share, key, layer, temporal, length, count }
    screen: [], // [kind, ...values]
    results: [], // { req, code }
    sent: [], // { what, code }
    left: [],
    boundary: {}, // voice|shareaudio -> the last seq sent before a mute (-1: none)
  }
  let diagnostic = ''
  let code = null
  const completed = new Promise((resolve) => {
    child.once('error', (error) => {
      diagnostic += String(error)
      resolve({ error })
    })
    child.once('close', (exitCode, signal) => {
      code = exitCode ?? signal
      resolve({ code })
    })
  })
  child.stdin.on('error', () => undefined)
  child.stderr.on('data', (data) => {
    diagnostic += data.toString()
  })
  lines.on('line', (line) => {
    const [kind, ...v] = line.split(' ')
    if (kind === 'connected') seen.connected.push({ session: Number(v[0]), transport: Number(v[1]) })
    else if (kind === 'voice') seen.voice[v[0]] = Number(v[2])
    else if (kind === 'opus') (seen.opus[v[0]] ??= []).push(v[1])
    else if (kind === 'shareaudio') seen.shareAudio[v[0]] = Number(v[1])
    else if (kind === 'frame') seen.frames.push({ sender: Number(v[0]), share: Number(v[1]), key: v[2] === '1', layer: Number(v[3]), temporal: Number(v[4]), length: Number(v[5]), count: Number(v[6]) })
    else if (kind === 'screen') seen.screen.push(v)
    else if (kind === 'result') seen.results.push({ req: Number(v[0]), code: Number(v[1]) })
    else if (kind === 'sent') seen.sent.push({ what: v[0], code: Number(v[1]) })
    else if (kind === 'left') seen.left.push({ session: Number(v[0]), reason: Number(v[1]) })
    else if (kind === 'boundary') seen.boundary[v[0]] = Number(v[1])
    else if (kind === 'stats') seen.stats = { sent: Number(v[0]), dropped: Number(v[1]), undecryptable: Number(v[2]), received: Number(v[3]) }
  })
  const peer = {
    seen,
    get session() {
      return seen.connected.at(-1)?.session
    },
    send: (command) => child.stdin.write(`${command}\n`),
    async wait(read, ms) {
      const deadline = Date.now() + ms
      while (Date.now() < deadline && code === null) {
        const value = read(seen)
        if (value) return value
        await sleep(100)
      }
      const value = read(seen)
      if (value) return value
      throw new Error(`Rust peer timed out or exited (${code ?? 'running'}): ${diagnostic.trim()}`)
    },
    async close() {
      child.stdin.write('quit\n')
      child.stdin.end()
      const result = await within(completed, 8000, 'Rust peer exit').catch(async (error) => {
        child.kill('SIGKILL')
        await completed
        throw error
      })
      if (result.code !== 0) throw new Error(`Rust peer exited: ${diagnostic.trim() || result.code || result.error}`)
    },
    kill() {
      child.kill('SIGKILL')
    },
  }
  return peer
}

// ── what the server relayed (its NEO_E2E_VOICE_TAP file) ─────────────────────
// One line per relayed c->s body: "<sender> <hex>". Voice is
// [hdr][target][seq u16]..., share audio [hdr][seq u16]... (type in the
// header's high nibble). The Go and Rust servers write it the same way.

/** The tap's lines so far. */
function tapLines() {
  const path = process.env.E2E_VOICE_TAP
  return path && existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []
}

function tapEntry(line) {
  const [sender, hex = ''] = line.split(' ')
  const type = Number.parseInt(hex.slice(0, 1), 16)
  const seq = Number.parseInt(type === 2 ? hex.slice(2, 6) : hex.slice(4, 8), 16)
  return { sender: Number(sender), type, seq }
}

/**
 * After a mute at tap line `from`, where `boundary` is the sequence number of
 * the last packet of `type` the sender handed over before the mute took
 * effect: waits until the server has relayed nothing more of that type from
 * `session` for a second (or 10 s pass), then splits what it relayed after
 * the mute into packets sent before it (seq <= boundary: in flight, allowed)
 * and packets sent after it (leaked: none is allowed). `live` says the tap
 * still records (the browser's own voice keeps arriving in it), so an empty
 * result is not a full tap's silence.
 */
async function relayedAfterMute(from, session, type, boundary, browserSession) {
  const deadline = Date.now() + 10000
  let count = -1
  let quietSince = Date.now()
  let mine = []
  let lines = []
  for (;;) {
    lines = tapLines().slice(from).map(tapEntry)
    mine = lines.filter((e) => e.sender === session && e.type === type)
    if (mine.length !== count) {
      count = mine.length
      quietSince = Date.now()
    } else if (Date.now() - quietSince >= 1000) break
    if (Date.now() > deadline) break
    await sleep(100)
  }
  const inFlight = mine.filter((e) => e.seq <= boundary)
  const leaked = mine.filter((e) => e.seq > boundary)
  const live = lines.filter((e) => e.sender === browserSession && e.type === 0).length >= 10
  return { inFlight: inFlight.length, leaked: leaked.map((e) => e.seq), live, detail: `${inFlight.length} relayed from before the mute (seq <= ${boundary}), ${leaked.length} from after it${leaked.length ? ` (seq ${leaked.slice(0, 8).map((e) => e.seq).join(', ')})` : ''}${live ? '' : '; the tap stopped recording'}` }
}

/**
 * Share audio that keeps decoding: `windows` one-second windows in a row,
 * each with at least `min` packets decoded (50 a second are sent) and the
 * share's level above silence, within `ms`. Returns { ok, detail }.
 */
async function sustainedShareAudio(p, session, { ms = 20000, windows = 3, min = 40 } = {}) {
  const deadline = Date.now() + ms
  const seen = []
  let run = 0
  let prev = (await audioOf(p, session))?.framesDecoded ?? 0
  while (Date.now() < deadline) {
    const levels = []
    for (let i = 0; i < 5; i++) {
      await sleep(200)
      levels.push(await level(p, session))
    }
    const now = (await audioOf(p, session))?.framesDecoded ?? 0
    levels.sort((x, y) => x - y)
    const w = { decoded: now - prev, levelDb: Math.round(levels[2]) }
    prev = now
    seen.push(w)
    run = w.decoded >= min && w.levelDb > -50 ? run + 1 : 0
    if (run >= windows) return { ok: true, detail: seen.slice(-windows).map((x) => `${x.decoded}/s ${x.levelDb} dB`).join(', ') }
  }
  return { ok: false, detail: `per second: ${seen.map((x) => `${x.decoded} ${x.levelDb} dB`).join(' | ')}` }
}

/** The browser's share hooks: data only (functions do not cross). */
const share = (p) =>
  p.page.evaluate(() => {
    const s = window.__mumbleNeo?.share
    return s ? JSON.parse(JSON.stringify({ local: s.local, outgoing: s.outgoing, viewers: s.viewers, audio: s.audio })) : null
  })
const viewerOf = async (p, session) => (await share(p))?.viewers?.[session] ?? null
const audioOf = async (p, session) => (await share(p))?.audio?.[session] ?? null
const level = (p, session) => p.page.evaluate((s) => window.__mumbleNeo?.share?.shareAudioLevel(s) ?? -100, session)
const memberBadge = (p, session) => p.page.locator(`.members [data-member-session="${session}"] .live-badge`)

/** A source for the browser's share: a canvas that moves, plus a tone. */
const setSource = (p) =>
  p.page.evaluate(
    ({ tone }) => {
      const w = 640
      const h = 360
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      let t = 0
      const draw = () => {
        g.fillStyle = 'rgb(230,30,30)'
        g.fillRect(0, 0, w / 2, h / 2)
        g.fillStyle = 'rgb(30,200,30)'
        g.fillRect(w / 2, 0, w / 2, h / 2)
        g.fillStyle = 'rgb(30,30,230)'
        g.fillRect(0, h / 2, w / 2, h / 2)
        g.fillStyle = 'rgb(230,220,30)'
        g.fillRect(w / 2, h / 2, w / 2, h / 2)
        g.fillStyle = 'rgb(255,255,255)'
        g.fillRect(((t * 8) % (w + 60)) - 60, h * 0.45, 60, h * 0.1)
        t++
      }
      draw()
      window.__shareSourceTimer = setInterval(draw, 33)
      window.__mumbleNeo.share.setDisplaySource(c, { fps: 30, audio: true, toneHz: tone })
    },
    { tone: TONE_HZ },
  )

async function startBrowserShare(p) {
  await p.page.locator('[data-share-toggle]').click()
  const panel = p.page.locator('.share-panel')
  await panel.waitFor({ timeout: 5000 })
  await panel.locator('input[type=checkbox]').check()
  await panel.locator('[data-share-primary]').click()
  return until(async () => ((await share(p))?.local?.phase === 'live' ? (await share(p)).local : null), 15000)
}

async function exercise(h, ctl, webTransport, rustTransport) {
  const tag = `${webTransport}-web ${rustTransport}-rust`
  const web = await h.join({ name: `ts-${webTransport}-${RUN}`, voice: 'alice', query: `?transport=${webTransport}` })
  if (!(await h.connected(web))) throw new Error('browser did not connect')
  let browserSession = await sessionOf(web, web.name)
  if (!browserSession) throw new Error('browser session was absent from its own roster')
  const native = { name: `rs-${rustTransport}-${RUN}`, voice: 'bob', signature: SIGNATURES.bob }
  const fixture = await web.page.evaluate(encodeTone, native.signature)
  if (fixture.length < 25) throw new Error('Opus encoder produced too few fixture packets')
  const packetFile = join(h.dir, `${native.name}.opus.hex`)
  writeFileSync(packetFile, fixture.join('\n') + '\n')
  const rust = launchPeer(process.env.NEO_MEDIA_PEER, new URL(h.url).host, native.name, rustTransport, packetFile)
  try {
    const ready = await rust.wait((s) => s.connected[0], args.timeout)
    h.check(`${tag}: Rust joined on the requested transport`, ready.session > 0 && ready.transport === expectedTransport[rustTransport], rustTransport)
    const used = await until(async () => ((await web.stats())?.transport === webTransport ? webTransport : null), 5000)
    h.check(`${tag}: the browser used the requested transport`, used === webTransport, `wanted ${webTransport}, now ${(await web.stats())?.transport}`)

    // ── 1. voice both ways ────────────────────────────────────────────────
    rust.send('voice on')
    const [heard, captured] = await Promise.all([
      h.hearPeer(web, native, args.settle, { stage: 'pre' }),
      rust.wait((s) => ((s.opus[browserSession]?.length ?? 0) >= 100 ? [...s.opus[browserSession]] : null), args.settle),
    ])
    h.check(`${tag}: the browser decrypted and played the Rust voice`, heard.heard && heard.session === ready.session, `${heard.peakHz} Hz`)
    const measured = await web.page.evaluate(measureCapture, { packets: captured, frequencies: web.signature })
    h.check(`${tag}: Rust decrypted the browser's microphone`, measured.decoded >= 90 && measured.clear >= 12, `${measured.clear}/${measured.decoded} frames carry the tone`)
    const voiceStats = await e2eeStats(web)
    h.check(`${tag}: the browser opened Rust voice with no authentication failure or replay`, voiceStats?.framesOpened > 0 && voiceStats.authFailed === 0 && voiceStats.replayed === 0)
    h.check(`${tag}: the server saw only ciphertext of the Rust voice`, await checkServerSawCiphertext(h, web, native, ready.session, { max: 24 }))
    h.check(`${tag}: …and of the browser voice`, await checkServerSawCiphertext(h, web, web, browserSession, { max: 24 }))

    // ── 2. mute and permissions ───────────────────────────────────────────
    const opened = async () => (await e2eeStats(web))?.framesOpened ?? 0
    // The peer keeps sending voice while self-muted; the server must drop
    // all of it. Packets sent before the mute took effect may still be in
    // flight and are told apart by their sequence numbers (the peer's
    // boundary: its last packet before the mute's Result came back).
    delete rust.seen.boundary.voice
    const muteFrom = tapLines().length
    const sentAtMute = rust.seen.stats?.sent ?? 0
    rust.send('selfmute on')
    const vb = await rust.wait((s) => ('voice' in s.boundary ? { seq: s.boundary.voice } : null), 10000)
    const vm = await relayedAfterMute(muteFrom, ready.session, 0, vb.seq, browserSession)
    h.check(`${tag}: a self-muted Rust peer: the server relays none of its voice sent after the mute`, vm.live && vm.leaked.length === 0, `${vm.detail}; the peer sent ${(rust.seen.stats?.sent ?? 0) - sentAtMute} voice packets since`)
    const m1 = await opened()
    await sleep(2000)
    const m2 = await opened()
    h.check(`${tag}: …and once those in flight are through, the browser opens no Rust voice at all`, m2 === m1, `${m1} -> ${m2} frames opened in 2 s`)
    rust.send('selfmute off')
    const back = await until(async () => ((await opened()) > m2 + 25 ? true : null), 10000)
    h.check(`${tag}: …and is heard again after unmuting`, Boolean(back))
    const before = rust.seen.results.length
    rust.send(`mute ${browserSession} on`)
    const refused = await rust.wait((s) => s.results[before], 10000).catch(() => null)
    h.check(`${tag}: Rust cannot server-mute another user without the right`, refused && refused.code !== 0, JSON.stringify(refused))

    // ── 3. screen shares with audio, both ways ────────────────────────────
    const rustSession = rust.session
    rust.send('share start 1')
    rust.send('share audio on')
    const started = await rust.wait((s) => s.screen.find((e) => e[0] === 'started'), 15000)
    h.check(`${tag}: the server accepted the Rust share`, Number(started[1]) > 0 && started[2] === '0', started.join(' '))
    await setSource(web)
    const live = await startBrowserShare(web)
    h.check(`${tag}: the browser's share went live`, Boolean(live), JSON.stringify(live))
    await until(async () => ((await memberBadge(web, rustSession).count()) === 1 ? true : null), 15000)
    h.check(`${tag}: the browser sees the Rust LIVE badge`, (await memberBadge(web, rustSession).count()) === 1)
    await memberBadge(web, rustSession).click()
    const drew = await until(async () => {
      const a = (await viewerOf(web, rustSession))?.framesRendered ?? 0
      await sleep(1500)
      const b = (await viewerOf(web, rustSession))?.framesRendered ?? 0
      return b > a && b > 10 ? { a, b } : null
    }, 25000)
    h.check(`${tag}: the browser decodes and draws the Rust share`, Boolean(drew), drew ? `${drew.a} -> ${drew.b}` : 'no frames')
    const px = await until(async () => {
      const p = await web.page.evaluate(([s, pts]) => window.__mumbleNeo?.share?.samplePixels(s, pts) ?? null, [rustSession, POINTS])
      if (!p || p.length === 0) return null
      const lum = p.map((c) => c[0] + c[1] + c[2])
      return Math.max(...lum) > 40 && Math.max(...lum) - Math.min(...lum) > 30 ? p : null
    }, 15000)
    h.check(`${tag}: the Rust share's picture is not black or flat`, Boolean(px), px ? px.map((c) => c.slice(0, 3).join(',')).join(' | ') : 'no picture')
    const sa1 = (await audioOf(web, rustSession))?.framesDecoded ?? 0
    await sleep(1500)
    const sa2 = (await audioOf(web, rustSession))?.framesDecoded ?? 0
    h.check(`${tag}: the browser decrypts and decodes the Rust share audio`, sa1 > 0 && sa2 > sa1, `${sa1} -> ${sa2}`)
    const stats3 = await e2eeStats(web)
    h.check(`${tag}: …no authentication failure`, stats3?.authFailed === 0, JSON.stringify(stats3))

    // Rust watches the browser's share.
    rust.send(`watch ${browserSession}`)
    const watchOk = await rust.wait((s) => s.screen.find((e) => e[0] === 'watch' && Number(e[1]) === browserSession), 10000).catch(() => null)
    h.check(`${tag}: the server accepted Rust's watch`, watchOk?.[3] === '0', watchOk?.join(' '))
    const got = await rust
      .wait((s) => (s.frames.filter((f) => f.sender === browserSession).length >= 3 && s.frames.some((f) => f.sender === browserSession && f.key) ? s.frames : null), 25000)
      .catch(() => null)
    h.check(`${tag}: Rust received the browser's share: a keyframe and more`, Boolean(got), JSON.stringify(rust.seen.frames.slice(0, 3)))
    h.check(`${tag}: …all of the browser's live share id`, Boolean(got) && got.filter((f) => f.sender === browserSession).every((f) => f.share === live?.shareId && f.length > 0))
    const shareAudio = await rust.wait((s) => ((s.shareAudio[browserSession] ?? 0) >= 25 ? s.shareAudio[browserSession] : null), 15000).catch(() => null)
    h.check(`${tag}: Rust decrypted the browser's share audio`, Boolean(shareAudio), `${rust.seen.shareAudio[browserSession] ?? 0} packets`)

    // A new watch asks for a keyframe.
    const keysBefore = rust.seen.frames.filter((f) => f.sender === browserSession && f.key).length
    rust.send(`unwatch ${browserSession}`)
    await sleep(500)
    rust.send(`watch ${browserSession}`)
    const rekey = await until(async () => (rust.seen.frames.filter((f) => f.sender === browserSession && f.key).length > keysBefore ? true : null), 15000)
    h.check(`${tag}: watching again brings a new keyframe`, Boolean(rekey))

    // Share audio off and on at the sharer. Rust's voice goes off first (and
    // drains), so every packet the browser opens afterwards is share audio.
    const voiceFrom = tapLines().length
    rust.send('voice off')
    await relayedAfterMute(voiceFrom, rustSession, 0, Number.POSITIVE_INFINITY, browserSession)
    delete rust.seen.boundary.shareaudio
    const audioFrom = tapLines().length
    rust.send('share audio off')
    const ab = await rust.wait((s) => ('shareaudio' in s.boundary ? { seq: s.boundary.shareaudio } : null), 10000)
    const am = await relayedAfterMute(audioFrom, rustSession, 2, ab.seq, browserSession)
    h.check(`${tag}: with Rust share audio off no share audio sent after it is relayed`, am.live && am.leaked.length === 0 && ab.seq >= 0, am.detail)
    // The share audio plays out of a buffer: wait for the tail to drain, then
    // its level must be silent and no new packet may arrive.
    const silent = await until(async () => {
      const v = []
      for (let i = 0; i < 8; i++) {
        v.push(await level(web, rustSession))
        await sleep(100)
      }
      v.sort((x, y) => x - y)
      return v[4] < -60 ? v[4] : null
    }, 8000, 0)
    h.check(`${tag}: with Rust share audio off the browser's share audio goes silent`, silent !== null && silent !== undefined, `${silent}`)
    // Nothing may reach the browser while it is off: the in-flight packets
    // are through (above), so it opens none at all.
    const off2 = await opened()
    await sleep(2000)
    const off3 = await opened()
    h.check(`${tag}: …and the browser opens no packet while it is off`, off3 === off2, `${off2} -> ${off3}`)
    rust.send('share audio on')
    const on = await until(async () => ((await opened()) > off3 + 25 ? true : null), 15000)
    h.check(`${tag}: …and again after turning it on`, Boolean(on))
    rust.send('voice on')

    // ── 4. recovery after server restarts ─────────────────────────────────
    if (ctl) {
      for (let n = 1; n <= RESTARTS; n++) {
        const label = `${tag}, restart ${n}`
        const connectedBefore = rust.seen.connected.length
        const startsBefore = rust.seen.screen.filter((e) => e[0] === 'started').length
        ctl('restart')
        h.check(`${label}: the browser reconnects`, await h.connected(web, 60000))
        const back = await until(async () => (rust.seen.connected.length > connectedBefore ? rust.seen.connected.at(-1) : null), 60000)
        h.check(`${label}: Rust reconnects by itself`, Boolean(back), JSON.stringify(rust.seen.connected))
        const rustNow = rust.session
        // The browser's roster is rebuilt after its reconnect: wait until it
        // lists Rust at its new session, so its own session id is not a stale
        // one (it can equal Rust's new one).
        const settled = await until(async () => ((await sessionOf(web, native.name)) === rustNow ? true : null), 30000)
        browserSession = await until(async () => {
          const s = await sessionOf(web, web.name)
          return s && s !== rustNow ? s : null
        }, 15000)
        h.check(`${label}: the browser's roster shows both users at their new sessions`, Boolean(settled && browserSession), `rust ${rustNow}, browser ${browserSession}`)
        const restarted = await until(() => (rust.seen.screen.filter((e) => e[0] === 'started').length > startsBefore ? rust.seen.screen.filter((e) => e[0] === 'started').at(-1) : null), 30000)
        h.check(`${label}: Rust's share starts again by itself`, Boolean(restarted) && restarted[2] === '1', restarted?.join(' '))
        h.check(`${label}: the browser's share comes back by itself`, Boolean(await until(async () => ((await share(web))?.local?.phase === 'live' ? true : null), 30000)), JSON.stringify((await share(web))?.local))
        // Automatic recovery, no click: the browser's viewer follows the Rust
        // share to its new session by itself, draws it and plays its audio.
        const viewerOpen = async () => (await web.page.locator(`.viewer[data-viewer-session="${rustNow}"]`).count()) === 1
        const redraws = () =>
          until(async () => {
            const a = (await viewerOf(web, rustNow))?.framesRendered ?? 0
            await sleep(1500)
            const b = (await viewerOf(web, rustNow))?.framesRendered ?? 0
            return b > a && b > 5 ? { a, b } : null
          }, 30000)
        // On failure say where the audio stopped: the browser's end-to-end
        // counters (keys it lacks, frames held), its decoder and what Rust
        // sent and dropped, and what the server relayed of it.
        const audioDiag = async (from) => {
          const relayed = tapLines().slice(from).map(tapEntry).filter((e) => e.sender === rustNow && e.type === 2).length
          return `browser e2ee ${JSON.stringify(await e2eeStats(web))}; share audio ${JSON.stringify(await audioOf(web, rustNow))}; rust ${JSON.stringify(rust.seen.stats)}; server relayed ${relayed} share audio packets of Rust since`
        }
        const autoFrom = tapLines().length
        const followed = await until(async () => ((await viewerOpen()) ? true : null), 30000)
        h.check(`${label}: the browser's viewer follows the Rust share to its new session by itself`, Boolean(followed))
        const redrew = followed ? await redraws() : null
        h.check(`${label}: …and draws it again by itself`, Boolean(redrew), redrew ? `${redrew.a} -> ${redrew.b}` : 'no frames')
        const autoAudio = followed ? await sustainedShareAudio(web, rustNow) : { ok: false, detail: 'no viewer' }
        h.check(`${label}: …and decodes its share audio again by itself, sustained`, autoAudio.ok, autoAudio.ok ? autoAudio.detail : `${autoAudio.detail}; ${await audioDiag(autoFrom)}`)

        // A manual rewatch, separately: close the viewer, open it again from
        // the badge; picture and sustained audio again.
        if (await viewerOpen()) await web.page.locator(`.viewer[data-viewer-session="${rustNow}"] [data-viewer-close]`).click()
        const closed = await until(async () => ((await viewerOpen()) ? null : true), 10000)
        h.check(`${label}: closing the viewer stops watching`, Boolean(closed))
        await sleep(500)
        const manualFrom = tapLines().length
        await memberBadge(web, rustNow).click()
        const reopened = await until(async () => ((await viewerOpen()) ? true : null), 10000)
        const redrewManual = reopened ? await redraws() : null
        h.check(`${label}: a manual rewatch draws the Rust share again`, Boolean(redrewManual), redrewManual ? `${redrewManual.a} -> ${redrewManual.b}` : 'no frames')
        const manualAudio = reopened ? await sustainedShareAudio(web, rustNow) : { ok: false, detail: 'no viewer' }
        h.check(`${label}: …and decodes its share audio, sustained`, manualAudio.ok, manualAudio.ok ? manualAudio.detail : `${manualAudio.detail}; ${await audioDiag(manualFrom)}`)
        // Rust watches the browser's new session.
        const framesBefore = rust.seen.frames.filter((f) => f.sender === browserSession).length
        const audioBefore = rust.seen.shareAudio[browserSession] ?? 0
        rust.send(`watch ${browserSession}`)
        const rframes = await until(() => (rust.seen.frames.filter((f) => f.sender === browserSession && f.key).length > 0 && rust.seen.frames.filter((f) => f.sender === browserSession).length > framesBefore ? true : null), 30000)
        h.check(`${label}: Rust receives the browser's share again`, Boolean(rframes))
        // Sustained: 100 more packets (2 s of it), then still more 2 s later.
        const raudio = await until(() => ((rust.seen.shareAudio[browserSession] ?? 0) >= audioBefore + 100 ? rust.seen.shareAudio[browserSession] : null), 20000)
        if (raudio) await sleep(2000)
        const rlater = rust.seen.shareAudio[browserSession] ?? 0
        h.check(`${label}: …with its share audio, sustained`, Boolean(raudio) && rlater >= raudio + 50, `${audioBefore} -> ${raudio ?? 'never +100'} -> ${rlater} 2 s later`)
        rust.send('voice on')
      }
    } else {
      console.log('\n  (no E2E_SERVER_CTL: the restart step is skipped)')
    }

    // ── end: stop the shares; both sides let go ───────────────────────────
    rust.send('share stop')
    const ended = await until(async () => ((await memberBadge(web, rust.session).count()) === 0 ? true : null), 10000)
    h.check(`${tag}: the Rust share's badge clears when Rust stops`, Boolean(ended))
  } finally {
    await rust.close()
  }
  const errors = web.errors.filter((error) => !/favicon|net::ERR_|certificate|WebTransport|WebSocket|ERR_/i.test(error))
  h.check(`${tag}: the browser reports no application errors`, errors.length === 0, errors.join('\n'))
  await web.close()
}

async function main() {
  if (!process.env.NEO_MEDIA_PEER || !process.env.E2E_VOICE_TAP) throw new Error('run this test through core/interop/web/media.sh')
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  try {
    await exercise(h, ctl, 'quic', 'relay')
    await exercise(h, ctl, 'relay', 'quic')
    await h.finish('Rust and the browser exchanged voice and screen shares with audio, and recovered from server restarts, over both transport pairings.')
  } catch (error) {
    await h.cleanup()
    throw error
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
