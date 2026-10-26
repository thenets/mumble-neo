/**
 * Screen sharing, end to end: real browsers, a real server, the real UI.
 *
 * The capture is the only thing faked: A's "screen" is a canvas with four
 * coloured quadrants and a moving bar, handed to the engine with the debug
 * hook's setDisplaySource (getDisplayMedia needs a person to pick a screen),
 * plus a stereo tone as its audio. Everything a person would do is done
 * through the UI (the Share screen button and panel, the LIVE badges, the
 * viewer's mute, slider and close buttons, the channel tree); the hook
 * (window.__mumbleNeo.share) only reads results back and injects frames.
 *
 *   1. A (admin) creates a second channel; A, B in the root channel, C in the
 *      other one. A shares with audio; B sees the LIVE badge in the member list
 *      and the channel tree, clicks it, and B's viewer shows A's colours,
 *      letterboxed, at a steady frame rate, with share audio playing, and A
 *      (self-muted) never lights up as talking on B's side.
 *   2. A turns share audio off and on: B's share audio goes silent and comes
 *      back, the picture keeps moving.
 *   3. B mutes the share audio, unmutes, sets 50 %: the engine applies it, and
 *      B's voice volume for A is untouched.
 *   4. C (other channel) sees the badge but cannot watch; the server refuses
 *      C's ScreenShareWatch too.
 *   5. D joins late and gets a picture within about 2 s (KeyframeRequest).
 *   6. Malformed frames injected into B's receive path never reach decode().
 *   7. A moves channel: the share ends, B's viewer closes, badges clear. A
 *      comes back, shares again, B watches, A stops with the Share button.
 *   8. The server restarts while A shares and B watches: A's share comes back
 *      by itself and B's viewer follows it to A's new session.
 *
 * Share modes run through it: A's first share is Fast (the default: 30 fps
 * declared, the sender's frame clock even, B's viewer paced with even drawn
 * intervals); mid-share A switches to High quality (5 fps, B keeps watching
 * the restarted share, drawn at once) and back; the share after the channel
 * move is started in High quality from the panel. Last, two more browsers
 * forced onto the WebSocket relay (?transport=relay) share and watch in Fast:
 * the pacing holds over TCP.
 *
 * Screenshots go to $E2E_SHOTS (default: a temp directory, printed).
 *
 * Usage: E2E_TARGET=screenshare-e2e.mjs web/integration/run.sh   (make e2e-screenshare)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Harness, parseArgs, RUN, serverCtl, sleep } from './harness.mjs'
import { checkServerSawCiphertext, e2eeStats } from './e2ee-checks.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''
const SHOTS = process.env.E2E_SHOTS || mkdtempSync(join(tmpdir(), 'mumble-neo-screenshare-'))
mkdirSync(SHOTS, { recursive: true })

/** The shared picture: 16:9, four quadrants, a white bar sweeping the middle band. */
const W = 1280
const H = 720
const QUADRANTS = [
  { at: [0.25, 0.25], name: 'red', rgb: [230, 30, 30] },
  { at: [0.75, 0.25], name: 'green', rgb: [30, 200, 30] },
  { at: [0.25, 0.8], name: 'blue', rgb: [30, 30, 230] },
  { at: [0.75, 0.8], name: 'yellow', rgb: [230, 220, 30] },
]
const TONE_HZ = 440
/** Share audio is "playing" above this level, "silent" below SILENT_DB. */
const LOUD_DB = -40
const SILENT_DB = -60
const MIN_FPS = 10

async function main() {
  const h = new Harness({ ...args, voices: ['alice', 'bob'] })
  await h.requireServer()
  const ctl = serverCtl()
  console.log(`screen sharing test against ${h.url}; screenshots in ${SHOTS}`)

  // ─── helpers ─────────────────────────────────────────────────────────────
  const shot = async (p, label) => {
    await p.page.screenshot({ path: join(SHOTS, `${label}-${p.label}.png`) }).catch(() => undefined)
  }
  const users = (p) => p.page.evaluate(() => (window.mumbleNeo?.getUsers() ?? []).map((u) => ({ ...u })))
  const sessionOf = async (p, name) => (await users(p)).find((u) => u.name === name)?.session ?? null
  /** The data half of window.__mumbleNeo.share (functions do not cross). */
  const share = (p) =>
    p.page.evaluate(() => {
      const s = window.__mumbleNeo?.share
      return s ? JSON.parse(JSON.stringify({ local: s.local, outgoing: s.outgoing, viewers: s.viewers, audio: s.audio })) : null
    })
  const viewer = (p, session) => share(p).then((s) => s?.viewers?.[session] ?? null)
  const level = (p, session) => p.page.evaluate((s) => window.__mumbleNeo?.share?.shareAudioLevel(s) ?? -100, session)
  const sample = (p, session) => p.page.evaluate(([s, pts]) => window.__mumbleNeo?.share?.samplePixels(s, pts) ?? null, [session, QUADRANTS.map((q) => q.at)])
  const until = async (f, within = 10000, every = 200) => {
    const deadline = Date.now() + within
    let last
    for (;;) {
      last = await f()
      if (last || Date.now() > deadline) return last
      await sleep(every)
    }
  }
  const near = (got, want, tol = 70) => got && want.every((c, i) => Math.abs(got[i] - c) <= tol)
  /** Wait until every quadrant shows its colour; returns { ok, px }. */
  const colours = async (p, session, within = 10000) => {
    let px = null
    const ok = await until(async () => {
      px = await sample(p, session)
      return px && QUADRANTS.every((q, i) => near(px[i], q.rgb))
    }, within)
    return { ok: Boolean(ok), px: px ? px.map((c) => c.slice(0, 3).join(',')).join(' | ') : 'no picture' }
  }
  /** Rendered frames per second over a window. */
  const fps = async (p, session, ms = 3000) => {
    const a = (await viewer(p, session))?.framesRendered ?? 0
    await sleep(ms)
    const b = (await viewer(p, session))?.framesRendered ?? 0
    return { fps: ((b - a) * 1000) / ms, a, b }
  }
  /**
   * The frame rate once it settles: a share that just started (or restarted)
   * spends its first second on the keyframe and the encoder's ramp, so 2 s
   * windows are measured until one reaches MIN_FPS, for up to `within`.
   */
  const steadyFps = async (p, session, within = 10000) => {
    const deadline = Date.now() + within
    let f
    do f = await fps(p, session, 2000)
    while (f.fps < MIN_FPS && Date.now() < deadline)
    return f
  }
  /** Median share audio level over a window (the hook samples it live). */
  const levelOver = async (p, session, ms = 2000) => {
    const v = []
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      v.push(await level(p, session))
      await sleep(100)
    }
    v.sort((x, y) => x - y)
    return v[Math.floor(v.length / 2)]
  }
  const waitLevel = (p, session, loud, within = 8000) =>
    until(async () => {
      const db = await levelOver(p, session, 1200)
      return (loud ? db > LOUD_DB : db < SILENT_DB) ? { db } : null
    }, within, 0)
  const memberBadge = (p, session) => p.page.locator(`.members [data-member-session="${session}"] .live-badge`)
  const treeBadge = (p, session) => p.page.locator(`.rail [data-session="${session}"] .live-badge`)
  const viewerPanel = (p) => p.page.locator('.viewer')
  const channelRow = (p, id) => p.page.locator(`[data-channel-id="${id}"] > .channel-row`).first()
  const enter = async (p, id) => {
    await p.page.locator(`[data-channel-id="${id}"] > .channel-row button.channel`).click()
    const me = p.name
    return until(async () => (await users(p)).find((u) => u.name === me)?.channel === id, 8000)
  }
  const menuItem = (p, text) => p.page.locator('[data-context-menu] [role=menuitem]', { hasText: text }).first()

  const MODE_LABEL = { quality: 'High quality', fast: 'Fast' }
  /** Share through the UI: the Share screen button, the mode, Share audio, Choose screen. */
  const startShare = async (p, { audio = true, mode } = {}) => {
    await p.page.locator('[data-share-toggle]').click()
    const panel = p.page.locator('.share-panel')
    await panel.waitFor({ timeout: 5000 })
    if (mode) await panel.locator('fieldset.share-mode label', { hasText: MODE_LABEL[mode] }).click()
    const box = panel.locator('input[type=checkbox]')
    if (audio) await box.check()
    else await box.uncheck()
    await panel.locator('[data-share-primary]').click()
    return until(async () => (await share(p))?.local?.phase === 'live', 10000)
  }
  /** The mode switch of a live share: the mode button, the segment, Done. Resolves with the new local state once live in it. */
  const switchMode = async (p, mode) => {
    const before = (await share(p))?.local?.shareId
    await p.page.locator('[data-share-mode]').click()
    const panel = p.page.locator('.share-panel[data-share-panel="live"]')
    await panel.waitFor({ timeout: 5000 })
    await panel.locator('label', { hasText: MODE_LABEL[mode] }).click()
    const l = await until(async () => {
      const x = (await share(p))?.local
      return x?.phase === 'live' && x.mode === mode && x.shareId !== before ? x : null
    }, 10000, 100)
    await panel.locator('[data-share-primary]').click().catch(() => undefined)
    return l
  }
  /** The viewer's pacing numbers, one line. */
  const pacingOf = (v) =>
    v
      ? `${v.paced ? 'paced' : 'not paced'}; arrival ${v.arrivalIntervalMs.toFixed(1)} ± ${v.arrivalJitterMs.toFixed(1)} ms, drawn ${v.renderIntervalMs.toFixed(1)} ± ${v.renderJitterMs.toFixed(1)} ms, playout ${v.playoutDelayMs.toFixed(0)} ms, late drops ${v.lateDrops}; median drawn ${v.renderMedianMs.toFixed(1)} ms, browser draw callbacks ${v.callbackIntervalMs.toFixed(1)} ± ${v.callbackJitterMs.toFixed(1)} ms (median ${v.callbackMedianMs.toFixed(1)}); of ${v.pacedFrames} frames ${v.earlyDraws} drawn early, ${v.lateArrivals} decoded late`
      : 'no viewer'
  /**
   * The viewer paced the share, judged on what the viewer controls:
   *   - every frame went through the playout delay (pacedFrames) and none was
   *     drawn ahead of its timestamp (earlyDraws: a bypassed pacer shows
   *     frames as they arrive, tens of ms early);
   *   - the delay stayed within 100 ms and absorbed the network's jitter, so
   *     at most 1 frame in 10 was decoded after its due time, unless the
   *     jitter outgrew the 100 ms the protocol allows (the delay at its cap);
   *   - frames were drawn every ~33 ms, as evenly as the browser's own draw
   *     callbacks allow. A loaded machine delivers those late and unevenly,
   *     and nothing can be drawn between them, so the interval and its spread
   *     are judged against the callbacks', not against an ideal 60 Hz.
   */
  const pacedWell = (v) => {
    if (v?.paced !== true || v.pacedFrames < 60 || v.earlyDraws !== 0 || v.playoutDelayMs > 100) return false
    if (v.lateArrivals > v.pacedFrames / 10 && v.playoutDelayMs < 95) return false
    const frame = 1000 / 30
    if (v.renderMedianMs < frame - 4 || v.renderMedianMs > 1.5 * Math.max(frame, v.callbackMedianMs)) return false
    return v.renderJitterMs < 10 + v.callbackJitterMs
  }
  /**
   * The frame clock is even: frames go out every ~33 ms, stamped exactly on
   * the slot grid, and their send times spread no more than 4 ms beyond what
   * the browser's timers add (a loaded machine fires them late, which the
   * clock does not catch up in a burst; the timestamps stay on the grid).
   */
  const clockEven = (o) =>
    !!o && Math.abs(o.sendIntervalMs - 1000 / 30) < 2 && o.offGridMs < 0.5 && o.sendJitterMs < 4 + 1.5 * o.slotLateJitterMs
  const senderOf = (o) =>
    o ? `${o.mode}, ${o.fps.toFixed(1)} fps (target ${o.targetFps}), send ${o.sendIntervalMs.toFixed(2)} ± ${o.sendJitterMs.toFixed(2)} ms (timer lateness ± ${o.slotLateJitterMs.toFixed(2)} ms, off grid ${o.offGridMs.toFixed(2)} ms), ${o.bytesPerFrame.toFixed(0)} B/frame, repeats ${o.repeated}` : 'no encoder'
  const setSource = (p) =>
    p.page.evaluate(
      ({ w, h, tone }) => {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const g = c.getContext('2d')
        let t = 0
        const draw = () => {
          const fill = (col, x, y, ww, hh) => {
            g.fillStyle = col
            g.fillRect(x, y, ww, hh)
          }
          fill('rgb(230,30,30)', 0, 0, w / 2, h / 2)
          fill('rgb(30,200,30)', w / 2, 0, w / 2, h / 2)
          fill('rgb(30,30,230)', 0, h / 2, w / 2, h / 2)
          fill('rgb(230,220,30)', w / 2, h / 2, w / 2, h / 2)
          // The moving part stays in the band between the sample points.
          fill('rgb(20,20,20)', 0, h * 0.42, w, h * 0.16)
          fill('rgb(255,255,255)', ((t * 12) % (w + 80)) - 80, h * 0.42, 80, h * 0.16)
          t++
        }
        draw()
        window.__shareSourceTimer = setInterval(draw, 33)
        window.__mumbleNeo.share.setDisplaySource(c, { fps: 30, audio: true, toneHz: tone })
      },
      { w: W, h: H, tone: TONE_HZ },
    )

  /**
   * The letterbox: where in the canvas element the picture lands (from a
   * screenshot of the element), and whether it is the share's aspect, whole.
   */
  const letterbox = async (p) => {
    const canvas = p.page.locator('canvas.viewer-canvas')
    const box = await canvas.boundingBox()
    const png = (await canvas.screenshot()).toString('base64')
    const fit = await canvas.evaluate((el) => getComputedStyle(el).objectFit)
    const r = await p.page.evaluate(async (b64) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.width
      c.height = img.height
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0)
      const d = g.getImageData(0, 0, c.width, c.height).data
      // Picture pixels are saturated (the quadrants) or the band; the bars are not.
      let x0 = c.width
      let y0 = c.height
      let x1 = -1
      let y1 = -1
      for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4
          const mx = Math.max(d[i], d[i + 1], d[i + 2])
          const mn = Math.min(d[i], d[i + 1], d[i + 2])
          if (mx - mn > 120) {
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y
          }
        }
      }
      return { w: c.width, h: c.height, x0, y0, x1, y1 }
    }, png)
    const pw = r.x1 - r.x0 + 1
    const ph = r.y1 - r.y0 + 1
    const aspect = pw / ph
    // The picture touches both edges on one axis and is centred on the other.
    const fillsW = r.x0 <= 2 && r.x1 >= r.w - 3
    const fillsH = r.y0 <= 2 && r.y1 >= r.h - 3
    const centredX = Math.abs(r.x0 - (r.w - 1 - r.x1)) <= 3
    const centredY = Math.abs(r.y0 - (r.h - 1 - r.y1)) <= 3
    return {
      ok: fit === 'contain' && Math.abs(aspect - W / H) < 0.04 && (fillsW || fillsH) && centredX && centredY,
      detail: `object-fit ${fit}; element ${Math.round(box?.width)}×${Math.round(box?.height)}; picture ${pw}×${ph} at ${r.x0},${r.y0} (aspect ${aspect.toFixed(3)}, want ${(W / H).toFixed(3)})`,
    }
  }

  /** Over a window, was `session` ever shown as talking on p's side? */
  const everTalking = async (p, session, ms = 4000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const lit = await p.page.evaluate(
        (s) => Boolean(document.querySelector(`.members [data-member-session="${s}"].is-speaking, .rail [data-session="${s}"].is-speaking`)),
        session,
      )
      if (lit) return true
      await sleep(100)
    }
    return false
  }

  // ─── 1. setup ────────────────────────────────────────────────────────────
  console.log('\n  setup: A (admin) makes a second channel; A and B in the root, C there')
  const aName = `sharer${RUN}`
  const a = await h.join({ name: aName, voice: 'alice', adminToken: TOKEN || undefined })
  a.label = 'A'
  const b = await h.join({ name: `viewer${RUN}`, voice: 'bob' })
  b.label = 'B'
  for (const p of [a, b]) await h.connected(p)
  await h.seesAll(a, [b.name])

  let other = null
  if (TOKEN) {
    await channelRow(a, 0).click({ button: 'right' })
    await menuItem(a, 'Create subchannel').click()
    const dlg = a.page.locator('[role=dialog]').last()
    await dlg.locator('input.dlg-input').first().fill(`Elsewhere ${RUN}`)
    await dlg.locator('button', { hasText: /^Create$/ }).click()
    const row = a.page.locator('[data-channel-id]', { has: a.page.locator('.channel-name', { hasText: `Elsewhere ${RUN}` }) }).last()
    await row.waitFor({ timeout: 10000 }).catch(() => undefined)
    other = Number(await row.getAttribute('data-channel-id').catch(() => NaN))
  }
  h.check('A created a second channel', Number.isFinite(other) && other > 0, `channel ${other}`)

  const c = await h.join({ name: `other${RUN}` })
  c.label = 'C'
  await h.connected(c)
  if (other) h.check('C moves to the other channel', await enter(c, other))

  // B hears A's voice: A's voice playback chain exists before the share starts.
  const heard = await h.hearPeer(b, a, args.settle)
  h.check(`B hears A's voice`, heard.heard, heard.heard ? `${heard.peakHz} Hz` : '')
  // A self-mutes: from now on anything that lights A up on B's side is share audio.
  await h.setMuted(a, true)
  await sleep(800)

  let aS = await sessionOf(b, aName)

  // ─── 2. share and watch ──────────────────────────────────────────────────
  console.log('\n  A shares with audio, B watches from the LIVE badge')
  await setSource(a)
  h.check('A goes live through the Share screen button', await startShare(a), JSON.stringify((await share(a))?.local))
  h.check(`A's own LIVE tag shows`, await until(async () => (await a.page.locator('.members .live-badge.is-own').count()) === 1, 5000))
  h.check(`B sees A's LIVE badge in the member list`, await until(async () => (await memberBadge(b, aS).count()) === 1, 10000))
  h.check(`B sees A's LIVE badge in the channel tree`, (await treeBadge(b, aS).count()) === 1)
  h.check('…a Watch button', (await memberBadge(b, aS).evaluate((el) => el.tagName)) === 'BUTTON')
  await memberBadge(b, aS).click()
  h.check(`B's viewer opens`, await viewerPanel(b).waitFor({ timeout: 5000 }).then(() => true).catch(() => false))
  const first = await colours(b, aS, 10000)
  h.check(`B's canvas shows A's colours`, first.ok, first.px)
  const f1 = await steadyFps(b, aS)
  h.check(`B renders at least ${MIN_FPS} fps`, f1.fps >= MIN_FPS, `${f1.fps.toFixed(1)} fps (${f1.a} -> ${f1.b})`)
  const audioOn = await waitLevel(b, aS, true, 10000)
  h.check('B plays A’s share audio', Boolean(audioOn), audioOn ? `${audioOn.db.toFixed(1)} dBFS` : `${(await levelOver(b, aS, 1000)).toFixed(1)} dBFS`)
  const sa1 = (await share(b))?.audio?.[aS]
  await sleep(1500)
  const sa2 = (await share(b))?.audio?.[aS]
  h.check('…its frames keep decoding', (sa2?.framesDecoded ?? 0) > (sa1?.framesDecoded ?? 0) && (sa1?.framesDecoded ?? 0) > 0, `${sa1?.framesDecoded} -> ${sa2?.framesDecoded}`)
  h.check(`A (self-muted) is never shown talking on B's side while share audio plays`, !(await everTalking(b, aS)))
  // Share audio is end-to-end encrypted on its own stream (docs/e2ee.md).
  const be = await e2eeStats(b)
  h.check('B opened the share audio, none failed authentication', be && be.framesOpened > 0 && be.authFailed === 0, be ? `opened ${be.framesOpened}` : 'no stats')
  await checkServerSawCiphertext(h, b, { name: aName, signature: [TONE_HZ] }, aS, { label: 'share audio', type: 2 })
  const lb = await letterbox(b)
  h.check('the picture is letterboxed (whole, centred, 16:9), not cropped or stretched', lb.ok, lb.detail)
  // Fast, the default mode: 30 fps on the frame clock, paced on the viewer.
  const aLocal = (await share(a))?.local
  h.check('A shares in Fast by default (30 fps declared)', aLocal?.mode === 'fast' && aLocal.framerate === 30, JSON.stringify(aLocal))
  h.check(`A's voice bar shows the mode`, ((await a.page.locator('[data-share-mode]').innerText().catch(() => '')) ?? '').trim() === 'Fast')
  const fastOut = await until(async () => {
    const o = (await share(a))?.outgoing
    return o && o.mode === 'fast' && o.sendIntervalMs > 0 ? o : null
  }, 5000)
  h.check(`A's frame clock is even (on the slot grid, send interval stddev under 4 ms beyond the timers' lateness)`, clockEven(fastOut), senderOf(fastOut))
  const fastView = await viewer(b, aS)
  h.check(`B's viewer paces the Fast share: on time, drawn every ~33 ms as evenly as the browser allows, within 100 ms of playout delay`, pacedWell(fastView), pacingOf(fastView))
  await shot(a, '01-sharing')
  await shot(b, '01-watching')

  // ─── 3. share audio off and on ───────────────────────────────────────────
  console.log('\n  A turns share audio off, then on')
  const audioBtn = a.page.locator('[data-share-audio]')
  await audioBtn.click()
  h.check(`A's share audio toggle reads off`, await until(async () => (await audioBtn.getAttribute('aria-pressed')) === 'false', 5000))
  const off = await waitLevel(b, aS, false, 8000)
  h.check(`B's share audio goes silent`, Boolean(off), off ? `${off.db.toFixed(1)} dBFS` : `${(await levelOver(b, aS, 1000)).toFixed(1)} dBFS`)
  const f2 = await fps(b, aS, 2000)
  h.check('…while the picture keeps rendering', f2.fps >= MIN_FPS, `${f2.fps.toFixed(1)} fps`)
  h.check(`…and B's viewer says the audio is paused`, /paused/i.test((await b.page.locator('[data-viewer-mute]').getAttribute('title')) ?? ''))
  await shot(b, '02-audio-off')
  await audioBtn.click()
  const back = await waitLevel(b, aS, true, 10000)
  h.check(`A turns it on again: B's share audio returns`, Boolean(back), back ? `${back.db.toFixed(1)} dBFS` : '')

  // ─── 4. B's own mute and volume ──────────────────────────────────────────
  console.log(`\n  B mutes A's share audio, unmutes, sets 50 %`)
  const voiceGain = () =>
    b.page.evaluate((s) => {
      const r = window.__neoTap?.speakers?.[s]
      return r?.postNode?.gain?.value ?? null
    }, aS)
  const voiceBefore = await voiceGain()
  await b.page.locator('[data-viewer-mute]').click()
  let au = await until(async () => {
    const x = (await share(b))?.audio?.[aS]
    return x?.muted === true && x.gain === 0 ? x : null
  }, 3000)
  h.check('the viewer mute mutes the share audio (muted, gain 0)', Boolean(au), JSON.stringify(au ?? (await share(b))?.audio?.[aS]))
  await b.page.locator('[data-viewer-mute]').click()
  au = await until(async () => {
    const x = (await share(b))?.audio?.[aS]
    return x?.muted === false && x.gain === 1 ? x : null
  }, 3000)
  h.check('…and unmutes (gain 1)', Boolean(au), JSON.stringify(au ?? (await share(b))?.audio?.[aS]))
  await b.page.locator('input.viewer-volume').fill('50')
  au = await until(async () => {
    const x = (await share(b))?.audio?.[aS]
    return x?.volume === 0.5 && Math.abs((x.gain ?? 0) - 0.5) < 1e-6 ? x : null
  }, 3000)
  h.check('the slider at 50 % sets volume and gain 0.5', Boolean(au), JSON.stringify(au ?? (await share(b))?.audio?.[aS]))
  const voiceAfter = await voiceGain()
  h.check(`B's voice volume for A is untouched`, voiceBefore === voiceAfter && voiceAfter === 1, `voice gain ${voiceBefore} -> ${voiceAfter}`)
  const stored = await b.page.evaluate(() => localStorage.getItem('mumble-neo:local-volumes:v1'))
  h.check('…in storage too', !stored || !stored.includes('"volume":0.5'), String(stored))
  await shot(b, '03-volume-50')

  // ─── 4b. the mode switched mid-share ──────────────────────────────────────
  console.log('\n  A switches to High quality mid-share and back to Fast; B keeps watching')
  let viewerGone = false
  const watchViewer = setInterval(() => {
    viewerPanel(b)
      .count()
      .then((n) => {
        if (n === 0) viewerGone = true
      })
      .catch(() => undefined)
  }, 100)
  const hqLocal = await switchMode(a, 'quality')
  h.check('A switches to High quality: the share restarts at 5 fps', hqLocal?.framerate === 5, JSON.stringify(hqLocal ?? (await share(a))?.local))
  h.check(`…A's voice bar reads HQ`, ((await a.page.locator('[data-share-mode]').innerText().catch(() => '')) ?? '').trim() === 'HQ')
  const hqCol = await colours(b, aS, 10000)
  h.check(`B's viewer follows the restarted share`, hqCol.ok, hqCol.px)
  await sleep(2000)
  const fq = await fps(b, aS, 4000)
  h.check('…drawn at 5 fps or less (2 at least)', fq.fps <= 5.5 && fq.fps >= 2, `${fq.fps.toFixed(1)} fps`)
  const hqView = await viewer(b, aS)
  h.check('…as frames come (High quality is not paced)', hqView?.paced === false, pacingOf(hqView))
  const hqOut = (await share(a))?.outgoing
  // The rate over ~3 s of send intervals: a one-second frame count can hold 6
  // frames 200 ms apart (both ends of the window) and still be 5 fps.
  h.check(`A's encoder: High quality, never above 5 fps`, hqOut?.mode === 'quality' && hqOut.targetFps <= 5 && hqOut.sendIntervalMs >= 195, senderOf(hqOut))
  const fastBack = await switchMode(a, 'fast')
  h.check('A switches back to Fast: 30 fps again', fastBack?.framerate === 30, JSON.stringify(fastBack ?? (await share(a))?.local))
  const fb = await steadyFps(b, aS)
  h.check(`B's viewer is back to ${MIN_FPS}+ fps`, fb.fps >= MIN_FPS, `${fb.fps.toFixed(1)} fps`)
  await sleep(2500)
  const fbOut = (await share(a))?.outgoing
  const fbView = await viewer(b, aS)
  h.check('…paced again', fbView?.paced === true, pacingOf(fbView))
  // This test pattern is cheap to encode, so neither mode fills the budget and
  // a keyframe in the one-second window swings the average: logged only (the
  // video lab asserts the ratio on content that does fill it).
  console.log(`     bytes per frame (last second): High quality ${hqOut?.bytesPerFrame.toFixed(0)}, Fast ${fbOut?.bytesPerFrame.toFixed(0)}`)
  clearInterval(watchViewer)
  h.check(`B's viewer never closed through both switches`, !viewerGone && (await viewerPanel(b).count()) === 1)
  await shot(a, '03b-mode-switched')

  // ─── 5. another channel cannot watch ─────────────────────────────────────
  console.log('\n  C, in another channel, cannot watch')
  if (other) {
    const cA = await sessionOf(c, aName)
    const tag = treeBadge(c, cA)
    h.check(`C sees A's LIVE tag in the channel tree`, await until(async () => (await tag.count()) === 1, 5000))
    h.check('…which is not a Watch button and says why', (await tag.evaluate((el) => el.tagName)) === 'SPAN' && /join their channel/i.test((await tag.getAttribute('title')) ?? ''), (await tag.getAttribute('title')) ?? '')
    await c.page.locator(`.rail .tree-user[data-session="${cA}"]`).first().click({ button: 'right' })
    await c.page.waitForSelector('[data-context-menu]', { timeout: 5000 }).catch(() => undefined)
    h.check(`…and A's menu offers no Watch screen`, (await menuItem(c, 'Watch screen').count()) === 0)
    await c.page.keyboard.press('Escape')
    const r = await c.page.evaluate((s) => window.__mumbleNeo.share.watch(s), cA)
    h.check(`the server refuses C's ScreenShareWatch`, r && r.ok === false && r.code === 'invalid-argument', JSON.stringify(r))
    h.check('…and C has no viewer', (await viewerPanel(c).count()) === 0 && !(await share(c))?.viewers?.[cA])
    await shot(c, '04-other-channel')
  }

  // ─── 6. a late joiner ────────────────────────────────────────────────────
  console.log('\n  D joins late and watches')
  const d = await h.join({ name: `late${RUN}` })
  d.label = 'D'
  await h.connected(d)
  const dA = await sessionOf(d, aName)
  await until(async () => (await memberBadge(d, dA).count()) === 1, 5000)
  const t0 = Date.now()
  await memberBadge(d, dA).click()
  const late = await colours(d, dA, 6000)
  const took = (Date.now() - t0) / 1000
  h.check('D gets a picture within about 2 s (a keyframe on request)', late.ok && took <= 2.5, `${took.toFixed(2)} s; ${late.px}`)
  await shot(d, '05-late-joiner')
  await d.close()
  h.peers.splice(h.peers.indexOf(d), 1)

  // ─── 7. malformed frames ─────────────────────────────────────────────────
  console.log(`\n  malformed frames on B's receive path`)
  const junk = [
    { label: 'random bytes marked key', bytes: Array.from({ length: 300 }, (_, i) => (i * 37 + 11) & 255), key: true },
    { label: 'a keyframe header at the wrong size', bytes: [0x82, 0x49, 0x83, 0x42, 0x00, 0x00, 0x0f, 0x00, 0x0f, 0, 0, 0, 0, 0, 0, 0], key: true },
    { label: 'a bad superframe index', bytes: [0x86, 0, 0, 0, 0, 0, 0xc1, 9, 9, 0xc1], key: true },
    { label: 'garbage mid-GOP', bytes: [0x00, 0x01, 0x02, 0x03], key: false, live: true },
  ]
  for (const j of junk) {
    const r = await b.page.evaluate(
      ({ s, bytes, key, live }) => window.__mumbleNeo.share.injectFrame(s, new Uint8Array(bytes), { key, live }),
      { s: aS, ...j },
    )
    h.check(`${j.label}: rejected, never reaches decode()`, r && r.rejected === true && r.reachedDecode === false, JSON.stringify(r))
  }
  const vInj = await viewer(b, aS)
  h.check('no injected frame was decoded', vInj?.injectedDecoded === 0, JSON.stringify(vInj))
  const after = await colours(b, aS, 8000)
  h.check('…and the picture recovers', after.ok, after.px)

  // ─── 8. A moves away; then shares again and stops ────────────────────────
  if (other) {
    console.log('\n  A moves to the other channel')
    h.check('A moves', await enter(a, other))
    h.check(`B's viewer closes`, await until(async () => (await viewerPanel(b).count()) === 0, 5000))
    h.check(`B's badges for A clear`, await until(async () => (await b.page.locator(`[data-session="${aS}"] .live-badge, [data-member-session="${aS}"] .live-badge`).count()) === 0, 5000))
    h.check(`A's share ended`, await until(async () => (await share(a))?.local?.phase === 'idle', 5000), JSON.stringify((await share(a))?.local))
    h.check(`…and A's Share button is not latched`, (await a.page.locator('[data-share-toggle]').getAttribute('aria-pressed')) !== 'true')
    await shot(a, '06-moved')
    await shot(b, '06-sharer-moved')
    h.check('A comes back', await enter(a, 0))
  }

  console.log('\n  A shares again in High quality; B watches; A stops with the Share button')
  h.check('A goes live again', await startShare(a, { mode: 'quality' }))
  h.check('…in High quality, chosen in the panel', (await share(a))?.local?.mode === 'quality', JSON.stringify((await share(a))?.local))
  await until(async () => (await memberBadge(b, aS).count()) === 1, 10000)
  await treeBadge(b, aS).click()
  const again = await colours(b, aS, 10000)
  h.check(`B watches again from the channel tree badge`, again.ok, again.px)
  h.check('…and the 50 % is remembered for A’s share audio', (await b.page.locator('input.viewer-volume').inputValue()) === '50')
  await a.page.locator('[data-share-toggle]').click()
  h.check('A stops', await until(async () => (await share(a))?.local?.phase === 'idle', 5000))
  h.check(`B's viewer closes`, await until(async () => (await viewerPanel(b).count()) === 0, 5000))
  h.check('every badge clears', await until(async () => (await b.page.locator('.live-badge').count()) + (await a.page.locator('.live-badge').count()) === 0, 5000))
  await shot(b, '07-stopped')

  // ─── 9. the server restarts mid-share ────────────────────────────────────
  if (ctl) {
    console.log('\n  the server restarts while A shares and B watches')
    h.check('A shares', await startShare(a, { mode: 'fast' }))
    await until(async () => (await memberBadge(b, aS).count()) === 1, 10000)
    await memberBadge(b, aS).click()
    h.check('B watches', (await colours(b, aS)).ok)
    ctl('restart')
    for (const p of [a, b]) h.check(`${p.label} reconnects`, await h.connected(p, 60000))
    const aS2 = await until(() => sessionOf(b, aName), 10000)
    h.check(`A's share comes back by itself`, await until(async () => (await share(a))?.local?.phase === 'live', 20000), JSON.stringify((await share(a))?.local))
    h.check(`…and B sees A live again`, await until(async () => (await memberBadge(b, aS2).count()) === 1, 15000), `A is session ${aS2} (was ${aS})`)
    h.check(`B's viewer follows A to the new session`, await until(async () => (await b.page.locator(`.viewer[data-viewer-session="${aS2}"]`).count()) === 1, 15000))
    const re = await colours(b, aS2, 15000)
    h.check('…and shows the picture again', re.ok, re.px)
    const f3 = await steadyFps(b, aS2)
    h.check('…moving', f3.fps >= MIN_FPS, `${f3.fps.toFixed(1)} fps`)
    const reAudio = await waitLevel(b, aS2, true, 10000)
    h.check('…with share audio', Boolean(reAudio), reAudio ? `${reAudio.db.toFixed(1)} dBFS` : '')
    await shot(a, '08-after-restart')
    await shot(b, '08-after-restart')
    aS = aS2
  } else {
    console.log('\n  (no E2E_SERVER_CTL: the restart step is skipped)')
  }

  // ─── 10. Fast over the WebSocket relay ───────────────────────────────────
  console.log('\n  over the WebSocket relay (?transport=relay): a Fast share stays evenly paced')
  if ((await share(a))?.local?.phase !== 'idle') {
    await a.page.locator('[data-share-toggle]').click()
    await until(async () => (await share(a))?.local?.phase === 'idle', 5000)
  }
  const r1 = await h.join({ name: `relaysharer${RUN}`, query: '?transport=relay' })
  r1.label = 'R1'
  const r2 = await h.join({ name: `relayviewer${RUN}`, query: '?transport=relay' })
  r2.label = 'R2'
  for (const p of [r1, r2]) await h.connected(p)
  const transportOf = (p) => p.page.evaluate(() => window.__mumbleNeo?.stats?.transport ?? null)
  for (const p of [r1, r2]) h.check(`${p.label} is on the relay`, (await until(async () => ((await transportOf(p)) === 'relay' ? 'relay' : null), 10000)) === 'relay', String(await transportOf(p)))
  await setSource(r1)
  h.check('R1 shares in Fast over the relay', await startShare(r1, { audio: false, mode: 'fast' }))
  const rS = await until(() => sessionOf(r2, r1.name), 10000)
  await until(async () => (await memberBadge(r2, rS).count()) === 1, 10000)
  await memberBadge(r2, rS).click()
  const rc = await colours(r2, rS, 15000)
  h.check(`R2 watches R1's share over the relay`, rc.ok, rc.px)
  const rf = await steadyFps(r2, rS)
  h.check(`…at ${MIN_FPS}+ fps`, rf.fps >= MIN_FPS, `${rf.fps.toFixed(1)} fps`)
  await sleep(4000)
  const rOut = (await share(r1))?.outgoing
  const rView = await viewer(r2, rS)
  console.log(`     relay sender: ${senderOf(rOut)}`)
  console.log(`     relay viewer: ${pacingOf(rView)}`)
  h.check(`R1's frame clock is even over the relay (on the slot grid, send interval stddev under 4 ms beyond the timers' lateness)`, clockEven(rOut), senderOf(rOut))
  h.check(`R2 draws evenly at ~30 fps over TCP (on time, interval ~33 ms as even as the browser allows, playout within 100 ms)`, pacedWell(rView), pacingOf(rView))
  await shot(r2, '09-relay-watching')

  const errs = h.pageErrors(/WebTransport|connection|closed|session|stream|reset|timed out|abort/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  writeFileSync(join(SHOTS, 'README.txt'), `screenshare-e2e screenshots, run ${RUN}\n`)
  console.log(`\n  screenshots in ${SHOTS}`)
  await h.finish('a screen share is seen, heard, controlled, refused, recovered and survives a server restart.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
