/**
 * Real-browser device switching test: change the microphone and the speakers
 * mid-call, over and over, and the call survives.
 *
 * A native client crashed when the input device changed mid-call (its audio
 * engine was torn down while being rebuilt for the new device). This suite is
 * the web client's guard against the same class of bug: a teardown race, a
 * stream nobody closes, a choice that shows in the UI but is not the device in
 * use.
 *
 * What a switch does in the web client: Settings > Input device / Output
 * device and the footer's device menus (the carets beside Mute and Deafen)
 * write the same setting (inputDeviceId / outputDeviceId). The settings store
 * hands it to engine.setDevices (state/bind.ts). A new input reopens the
 * microphone (getUserMedia with { deviceId: { exact } }), stops the old
 * tracks and builds a new MediaStreamSource -> 'neo-capture' worklet, whose
 * port goes to the engine worker; the encoder there keeps running. A new
 * output is AudioContext.setSinkId on the one context every playback node
 * lives in, so nothing is rebuilt (engine/client.ts, audio/graph.ts).
 *
 * How it drives them:
 *   - through the real UI: the footer device menus, one item at a time;
 *   - storms (many switches, with gaps from 0 to 300 ms, and bursts with no
 *     gap at all, which is where teardown races live): by writing the setting
 *     the way another tab does (localStorage plus a storage event). The
 *     settings store takes that into the same store update and the same
 *     engine.setDevices call that a click makes, so the client code under test
 *     is the same; only the click itself is skipped, which a UI cannot do
 *     back to back anyway.
 *   - a devicechange event in the middle of a storm (synthetic: headless
 *     Chromium cannot plug a device in, so the listeners run but the list
 *     returned by enumerateDevices stays the same).
 *
 * What it measures, on top of the shared tap (tap.mjs), with an init script of
 * its own: every stream getUserMedia returned, every MediaStreamSource and the
 * 'neo-capture' node it feeds, and which of those were disconnected. So
 * "the talker uses the device chosen last" is the deviceId of the live track
 * feeding the live capture node (not what the UI shows), and "nothing leaked"
 * is: one live capture node, and one live microphone stream, that one.
 *
 * Headless Chromium (--use-fake-device-for-media-stream) offers "Fake Default
 * Audio Input" plus two fake inputs and the same for outputs. Every fake input
 * plays the peer's fixture file, so the listener hears the same voice whichever
 * input is chosen; which input is in use is proven by the track, not by ear.
 * Fake outputs accept setSinkId and AudioContext.sinkId follows, and the
 * context keeps rendering (the tap's analysers sit in that context, so "the
 * listener still hears" is measured after each sink change), but no sound
 * reaches a real device: that a physical speaker changes is not covered.
 *
 * Usage: E2E_TARGET=devices-e2e.mjs web/integration/run.sh (make e2e-devices)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

const SETTINGS_KEY = 'mumble-neo:settings:v1'
/** How long a switch may take to land (the microphone reopens). */
const SETTLE_MS = 8000
/** How long the listener gets to hear the talker again after a switch. */
const HEAR_MS = 12000
/** The debug hook's counters are published about once a second. */
const STATS_MS = 4000

/** Injected before any page script, after the shared tap (tap.mjs). */
function deviceTap() {
  if (window.__devTap) return
  const t = { streams: [], captures: [], rejections: [] }
  window.__devTap = t
  window.addEventListener('unhandledrejection', (e) => t.rejections.push(String(e.reason?.stack ?? e.reason)))

  const md = navigator.mediaDevices
  const gum = md.getUserMedia.bind(md)
  md.getUserMedia = async (c) => {
    const s = await gum(c)
    if (s.getAudioTracks().length) t.streams.push(s)
    return s
  }

  const createSource = AudioContext.prototype.createMediaStreamSource
  AudioContext.prototype.createMediaStreamSource = function (stream) {
    const node = createSource.call(this, stream)
    node.__devStream = stream
    return node
  }

  const connect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = connect.call(this, dest, ...rest)
    // The graph builds source, then the 'neo-capture' node (the tap records
    // it as __neoTap.capture), then source.connect(node).
    if (this.__devStream && dest && dest === window.__neoTap?.capture?.node && !dest.__devStream) {
      dest.__devStream = this.__devStream
      t.captures.push({ node: dest, stream: this.__devStream })
    }
    return out
  }
  const disconnect = AudioNode.prototype.disconnect
  AudioNode.prototype.disconnect = function (...a) {
    // endCapture() calls node.disconnect() with no argument.
    if (a.length === 0) this.__devGone = true
    return disconnect.apply(this, a)
  }
}

/** Evaluated in the page: everything the checks read, in one go. */
function snapshot(key) {
  const t = window.__devTap
  const tap = window.__neoTap
  const hook = window.__mumbleNeo
  const live = t.captures.filter((c) => !c.node.__devGone)
  const cur = live[live.length - 1]
  const track = cur?.stream.getAudioTracks()[0]
  const liveStreams = t.streams.filter((s) => s.getTracks().some((x) => x.readyState === 'live'))
  let settings = {}
  try {
    settings = JSON.parse(localStorage.getItem(key) ?? '{}').settings ?? {}
  } catch {
    settings = {}
  }
  return {
    phase: hook?.phase ?? null,
    connected: Boolean(hook?.stats?.connected),
    framesEncoded: hook?.stats?.framesEncoded ?? 0,
    gateOpen: Boolean(hook?.stats?.gateOpen),
    decoded: Object.values(hook?.speakers ?? {}).reduce((n, s) => n + (s.framesDecoded ?? 0), 0),
    opened: t.streams.length,
    captures: t.captures.length,
    liveCaptures: live.length,
    liveStreams: liveStreams.length,
    onlyInUseLive: liveStreams.length === 1 && liveStreams[0] === cur?.stream,
    inUse: track ? { deviceId: track.getSettings().deviceId ?? '', label: track.label, readyState: track.readyState, enabled: track.enabled } : null,
    sinkId: typeof tap?.ctx?.sinkId === 'string' ? tap.ctx.sinkId : JSON.stringify(tap?.ctx?.sinkId ?? null),
    ctxState: tap?.ctx?.state ?? 'none',
    playbackNodes: (tap?.nodes ?? []).filter((r) => !r.share).length,
    inputSetting: settings.inputDeviceId ?? '',
    outputSetting: settings.outputDeviceId ?? '',
    rejections: t.rejections.slice(),
  }
}

/**
 * Evaluated in the page: apply `steps` ({ key, value } or { devicechange: true })
 * one after another, waiting gaps[i % gaps.length] ms after each (0: not at
 * all, the next one runs in the same task).
 */
async function storm({ key, steps, gaps }) {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.devicechange) {
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
    } else {
      const stored = JSON.parse(localStorage.getItem(key))
      stored.settings[s.key] = s.value
      localStorage.setItem(key, JSON.stringify(stored))
      window.dispatchEvent(new StorageEvent('storage', { key }))
    }
    const gap = gaps[i % gaps.length]
    if (gap > 0) await new Promise((r) => setTimeout(r, gap))
  }
}

/** The deviceId a track reports for a setting ('' is the default device). */
const trackIdOf = (setting) => setting || 'default'
const short = (id) => (id ? id.slice(0, 8) : "''")

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`device switching test against ${h.url}`)

  // Warnings the client logs when a device step fails (it does not throw).
  const warnings = new Map()
  const beforeGoto = (name) => async (page) => {
    warnings.set(name, [])
    page.on('console', (m) => {
      if (m.type() === 'warning' && /mumble-neo:/.test(m.text())) warnings.get(name).push(m.text())
    })
    await page.addInitScript(deviceTap)
  }
  const alice = await h.join({ name: `alice${RUN}`, voice: 'alice', beforeGoto: beforeGoto(`alice${RUN}`) })
  const bob = await h.join({ name: `bob${RUN}`, voice: 'bob', beforeGoto: beforeGoto(`bob${RUN}`) })
  for (const [peer, other] of [[alice, bob], [bob, alice]]) {
    h.check(`${peer.name} sees ${other.name}`, (await h.seesAll(peer, [other.name])).ok)
  }

  const snap = (peer) => peer.page.evaluate(snapshot, SETTINGS_KEY)
  const waitSnap = async (peer, ok, within = SETTLE_MS) => {
    const deadline = Date.now() + within
    let s = await snap(peer)
    while (!ok(s) && Date.now() < deadline) {
      await sleep(100)
      s = await snap(peer)
    }
    return s
  }
  const runStorm = (peer, key, steps, gaps) => peer.page.evaluate(storm, { key: SETTINGS_KEY, steps: steps.map((v) => (v === DEVICECHANGE ? v : { key, value: v })), gaps })
  const DEVICECHANGE = { devicechange: true }
  /** Wait until the peer's own voice gate is open: it is transmitting right now. */
  const whenTalking = (peer) => peer.page.waitForFunction(() => window.__mumbleNeo?.stats?.gateOpen === true, null, { timeout: 5000 }).catch(() => undefined)

  console.log('\n  before any switch')
  const first = await h.hearPeer(bob, alice, args.settle)
  h.check(`${bob.name} hears ${alice.name}`, first.heard, `${first.peakHz} Hz, ${first.ratio.toFixed(1)}x`)
  const firstBack = await h.hearPeer(alice, bob, args.settle)
  h.check(`${alice.name} hears ${bob.name}`, firstBack.heard, `${firstBack.peakHz} Hz, ${firstBack.ratio.toFixed(1)}x`)

  const list = (peer, kind) =>
    peer.page.evaluate(
      async (k) => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === k && d.deviceId !== 'default' && d.deviceId !== '').map((d) => ({ id: d.deviceId, label: d.label })),
      kind,
    )
  const inputs = await list(alice, 'audioinput')
  const outputs = await list(bob, 'audiooutput')
  h.check('the browser offers at least two inputs besides the default', inputs.length >= 2, inputs.map((d) => d.label).join(', '))
  h.check('the browser offers at least two outputs besides the default', outputs.length >= 2, outputs.map((d) => d.label).join(', '))
  if (inputs.length < 2 || outputs.length < 2) return h.finish('')
  // Every setting value a picker offers: '' (Default) and each device.
  const inChoices = ['', ...inputs.map((d) => d.id)]
  const outChoices = ['', ...outputs.map((d) => d.id)]
  const labelOf = (devs, v) => (v ? devs.find((d) => d.id === v).label : 'Default')

  /** Open the footer's device menu (if it is not open already). */
  const openMenu = async (peer, input) => {
    const menu = peer.page.getByRole('menu', { name: input ? 'Microphone' : 'Speakers' })
    if (!(await menu.isVisible())) await peer.page.locator(`button[title="${input ? 'Choose microphone' : 'Choose speakers'}"]`).first().click()
    await menu.waitFor({ state: 'visible', timeout: 5000 })
    return menu
  }
  const closeMenu = async (peer, input) => {
    const menu = peer.page.getByRole('menu', { name: input ? 'Microphone' : 'Speakers' })
    if (await menu.isVisible()) await peer.page.keyboard.press('Escape')
  }
  const pick = async (peer, input, label) => {
    const menu = await openMenu(peer, input)
    await menu.getByRole('menuitemradio', { name: label, exact: true }).click({ timeout: 5000 })
    await closeMenu(peer, input)
  }

  // ── checks ────────────────────────────────────────────────────────────────

  /** The session is up and its published stats say so. */
  const isLinked = (s) => s.phase === 'connected' && s.connected

  /** The talker is connected and capturing from `setting`, with nothing left over. */
  const inputLanded = (setting) => (s) =>
    s.inputSetting === setting && s.inUse?.deviceId === trackIdOf(setting) && s.inUse.readyState === 'live' && s.liveCaptures === 1 && s.onlyInUseLive
  async function checkInput(label, setting, { hear = true } = {}) {
    const s = await waitSnap(alice, inputLanded(setting))
    h.check(
      `${label}: ${alice.name} captures from the input chosen last, and only from it`,
      inputLanded(setting)(s),
      `chose ${short(setting)}, in use ${s.inUse ? `${short(s.inUse.deviceId)} (${s.inUse.label}, ${s.inUse.readyState})` : 'nothing'}, ` +
        `live capture nodes ${s.liveCaptures}, live mic streams ${s.liveStreams} of ${s.opened} opened`,
    )
    // The stats (and their connected flag) are published about once a second:
    // wait for them as for the encoding check below; a dropped session stays down.
    const linked = await waitSnap(alice, isLinked, STATS_MS)
    h.check(`${label}: ${alice.name} is still connected`, isLinked(linked), `phase=${linked.phase}, stats connected=${linked.connected}`)
    const before = linked.framesEncoded
    if (!hear) return
    const heard = await h.hearPeer(bob, alice, HEAR_MS)
    h.check(`${label}: ${bob.name} still hears ${alice.name}`, heard.heard, `${heard.peakHz} Hz, ${heard.ratio.toFixed(1)}x, rms ${heard.rms.toFixed(3)}`)
    // The counters are published about once a second.
    const after = await waitSnap(alice, (x) => x.framesEncoded > before, STATS_MS)
    h.check(`${label}: ${alice.name} is still encoding`, after.framesEncoded > before, `${before} -> ${after.framesEncoded} frames`)
  }

  const outputLanded = (setting) => (s) => s.outputSetting === setting && s.sinkId === setting && s.ctxState === 'running'
  async function checkOutput(label, setting, nodes) {
    const s = await waitSnap(bob, outputLanded(setting))
    h.check(
      `${label}: ${bob.name} plays to the output chosen last`,
      outputLanded(setting)(s),
      `chose ${short(setting)}, context sink ${short(s.sinkId)}, context ${s.ctxState}`,
    )
    const linked = await waitSnap(bob, isLinked, STATS_MS)
    h.check(`${label}: ${bob.name} is still connected`, isLinked(linked), `phase=${linked.phase}, stats connected=${linked.connected}`)
    h.check(`${label}: ${bob.name}'s playback nodes were not rebuilt`, s.playbackNodes === nodes, `${s.playbackNodes} (was ${nodes})`)
    const before = linked.decoded
    const heard = await h.hearPeer(bob, alice, HEAR_MS)
    h.check(`${label}: ${bob.name} still hears ${alice.name}`, heard.heard, `${heard.peakHz} Hz, ${heard.ratio.toFixed(1)}x, rms ${heard.rms.toFixed(3)}`)
    const after = await waitSnap(bob, (x) => x.decoded > before, STATS_MS)
    h.check(`${label}: ${bob.name} is still decoding`, after.decoded > before, `${before} -> ${after.decoded} frames`)
  }

  // ── inputs ────────────────────────────────────────────────────────────────

  console.log('\n  the microphone, through the footer menu')
  for (const v of [inChoices[1], inChoices[2], '', inChoices[1]]) {
    await pick(alice, true, labelOf(inputs, v))
    await checkInput(`menu -> ${labelOf(inputs, v)}`, v, { hear: v === inChoices[1] })
  }

  console.log('\n  the microphone, many times with varied gaps')
  {
    const steps = []
    for (let i = 0; i < 14; i++) steps.push(inChoices[(i + 2) % inChoices.length])
    await runStorm(alice, 'inputDeviceId', steps, [250, 0, 40, 5, 120, 0, 0, 15, 300, 1, 60, 0])
    await checkInput('14 switches, 0-300 ms apart', steps.at(-1))
  }

  console.log('\n  the microphone, back to back with no gap, while transmitting')
  for (const last of [inChoices[2], '', inChoices[1]]) {
    const steps = []
    for (let i = 0; i < 9; i++) steps.push(inChoices[i % inChoices.length])
    steps.push(last)
    await whenTalking(alice)
    await runStorm(alice, 'inputDeviceId', steps, [0])
    await checkInput(`10 switches in one task, ending on ${labelOf(inputs, last)}`, last)
  }

  console.log('\n  the microphone, with a device list change in the middle')
  {
    const steps = [inChoices[1], inChoices[2], DEVICECHANGE, '', inChoices[2], DEVICECHANGE, inChoices[1], inChoices[2]]
    await runStorm(alice, 'inputDeviceId', steps, [0, 20, 0, 3])
    await checkInput('switches around two devicechange events', inChoices[2])
    const menu = await openMenu(alice, true)
    const items = await menu.getByRole('menuitemradio').allInnerTexts()
    await closeMenu(alice, true)
    h.check(
      'the microphone menu still lists every input after devicechange',
      inputs.every((d) => items.some((t) => t.includes(d.label))),
      items.join(' | '),
    )
  }

  // ── outputs ───────────────────────────────────────────────────────────────

  const nodes = (await snap(bob)).playbackNodes
  console.log('\n  the speakers, through the footer menu')
  for (const v of [outChoices[1], outChoices[2], '', outChoices[2]]) {
    await pick(bob, false, labelOf(outputs, v))
    await checkOutput(`menu -> ${labelOf(outputs, v)}`, v, nodes)
  }

  console.log('\n  the speakers, many times with varied gaps, then back to back while receiving')
  {
    const steps = []
    for (let i = 0; i < 14; i++) steps.push(outChoices[i % outChoices.length])
    await runStorm(bob, 'outputDeviceId', steps, [250, 0, 40, 5, 120, 0, 0, 15, 300, 1, 60, 0])
    await checkOutput('14 switches, 0-300 ms apart', steps.at(-1), nodes)
  }
  for (const last of ['', outChoices[1], outChoices[2]]) {
    const steps = []
    for (let i = 0; i < 9; i++) steps.push(outChoices[(i + 1) % outChoices.length])
    steps.push(last)
    await whenTalking(alice) // bob is receiving her right now
    await runStorm(bob, 'outputDeviceId', steps, [0])
    await checkOutput(`10 switches in one task, ending on ${labelOf(outputs, last)}`, last, nodes)
  }
  {
    const steps = [outChoices[2], DEVICECHANGE, outChoices[1], '', DEVICECHANGE, outChoices[2], outChoices[1]]
    await runStorm(bob, 'outputDeviceId', steps, [0, 10, 0])
    await checkOutput('switches around two devicechange events', outChoices[1], nodes)
  }

  console.log('\n  both at once: the talker changes the microphone while the listener changes the speakers')
  {
    const ins = []
    const outs = []
    for (let i = 0; i < 12; i++) {
      ins.push(inChoices[(i + 1) % inChoices.length])
      outs.push(outChoices[(i + 2) % outChoices.length])
    }
    await whenTalking(alice)
    await Promise.all([runStorm(alice, 'inputDeviceId', ins, [0, 0, 7, 0, 30]), runStorm(bob, 'outputDeviceId', outs, [0, 11, 0, 0, 25])])
    await checkInput('concurrent storms', ins.at(-1))
    await checkOutput('concurrent storms', outs.at(-1), nodes)
  }

  console.log('\n  after the storm')
  const back = await h.hearPeer(alice, bob, HEAR_MS)
  h.check(`${alice.name} still hears ${bob.name} (her playback survived her input switches)`, back.heard, `${back.peakHz} Hz, ${back.ratio.toFixed(1)}x`)
  for (const peer of [alice, bob]) {
    const s = await snap(peer)
    h.check(`${peer.name} had no unhandled promise rejection`, s.rejections.length === 0, s.rejections.slice(0, 3).join(' | '))
    const w = warnings.get(peer.name) ?? []
    h.check(`${peer.name} logged no device or audio warning`, w.length === 0, w.slice(0, 3).join(' | '))
    h.check(`${peer.name} is still connected`, s.phase === 'connected' && s.connected, `phase=${s.phase}`)
  }
  const a = await snap(alice)
  console.log(`   (${alice.name} opened the microphone ${a.opened} times; ${a.captures} capture nodes built, ${a.liveCaptures} live)`)

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('neither browser logged an error or threw', errs.length === 0, `${errs.length} errors`)

  await h.finish('the microphone and the speakers changed mid-call, many times, and the call went on.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
