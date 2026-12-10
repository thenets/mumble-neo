/**
 * The native Windows app against a real server and real web clients: voice
 * both ways, end-to-end encrypted, on QUIC and on the relay, and recovery
 * after a server restart.
 *
 * The server and the headless Chromium web clients run on the Mac host (as
 * every browser suite: web/integration/run.sh, bound to 0.0.0.0, with
 * E2E_HOST the UTM shared network's gateway, 192.168.64.1, which the VM
 * reaches). The app runs in the mumble-neo-win VM, in neo's desktop session
 * (windows/vm/run-interactive.ps1), in its test mode, driven over TCP
 * (NEO_TEST_CONTROL): web/integration/native-e2e.mjs's RemoteTcp transport.
 * Test mode keeps the app off the Credential Manager and the audio devices
 * (a fresh in-memory identity, Neo.Audio's virtual device: the 1100 Hz tone
 * in, the mix recorded to a WAV that the suite reads through "record-tail").
 *
 *   1. QUIC: the app and a web client hear each other (tap.mjs on the web
 *      side, Goertzel on the app's recording), the server relayed only
 *      ciphertext, a screenshot.
 *   2. Chat: the channel, a mention, a direct message, unread counts and
 *      the badge (stepChat); 2b. real toasts, the taskbar badge, a desktop
 *      screenshot and a click on a toast (stepChatDesktop, Windows only).
 *   3. (Phase 3, whisper and targets) hook: stepWhisper.
 *   4. Server restart while the app is in Side and self-muted: it
 *      reconnects, Restore puts it back in Side and muted, voice flows again.
 *   5. Relay forced on both sides: the same hearing and ciphertext checks.
 *   6. (Phase 3, avatars) hook: stepAvatars. 7. (Phase 3, voice controls)
 *      hook: stepVoiceControls. Identity (Phase 3) hook: stepIdentity.
 *   8. Camera video: the app's synthetic camera to a web client and
 *      a second app (dark), the web client's camera to the app (stepCamera).
 *   9. Devices: the input and output device switched many times during a
 *      call, then the app is alive, connected, and voice flows (stepDevices,
 *      below; Windows only, selected with WINDOWS_E2E_STEPS for now).
 *
 * A Phase 3 lane turns its step on by adding it to STEPS below (or for a
 * try, WINDOWS_E2E_STEPS=quic,chat,restart,relay).
 *
 * Every app instance must quit cleanly ("quit", exit 0). Screenshots (the
 * app's own window, PrintWindow in the VM, fetched by scp) go to
 * .gate/logs/windows-e2e/.
 *
 * Usage: WINDOWS_GATE=1 make windows-e2e (builds the app in the VM in
 * C:\neo\$WINDOWS_E2E_LANE, holds windows/vm/lock.sh for the whole run).
 * WINDOWS_LANE names the VM folder, WINDOWS_APP the exe in the VM.
 */
import { Harness, RUN, parseArgs, serverCtl, sleep } from '../../web/integration/harness.mjs'
import {
  RemoteTcp, WindowsVm, runNativeSuite, stepQuic, stepChat, stepChatDesktop, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera, BOB, NO_DENOISE, TONE_HZ, fmt,
} from '../../web/integration/native-e2e.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

/** Every step by name; the Phase 3 lanes' are hooks until their app side lands. */
const ALL = {
  quic: stepQuic,
  chat: stepChat,
  'chat-desktop': stepChatDesktop,
  'close-alice': closeAlice,
  whisper: stepWhisper,
  restart: stepRestart,
  relay: stepRelay,
  identity: stepIdentity,
  avatars: stepAvatars,
  voice: stepVoiceControls,
  camera: stepCamera,
  devices: stepDevices,
}

/** The steps that run (Phase 3 adds chat after quic, whisper before restart, avatars and voice at the end). */
const STEPS = ['quic', 'chat', 'chat-desktop', 'close-alice', 'whisper', 'restart', 'relay', 'avatars', 'identity', 'voice', 'camera']

/** "health"'s fields (TestModeIO: ui_ms, renders, voice_out, ...), or null. */
async function health(app) {
  const mark = app.lines.length
  app.send('health')
  return app.waitFor('health', () => true, 5000, mark)
}

/**
 * 9. Devices (Windows): the input and the output device switched many times
 * during a call, with no gap, a few ms, or while audio flows, mixed with the
 * AGC toggle; each switch goes Settings -> AudioBridge -> AudioController and
 * rebuilds the audio engine on the UI thread. Afterwards the app answers
 * (no UI stall), has not reconnected, its engine runs with no error and
 * renders, and voice flows both ways with a web client.
 *
 * Test mode's devices are Neo.Audio's virtual device (one endpoint, no OS
 * audio: inaudible), so this is the app's wiring of a switch during a real
 * call. Real WASAPI endpoints are switched in Neo.Platform.Tests'
 * DeviceSwitchTests; the rebuild's races (removals, losses, many devices) in
 * Neo.Audio.Tests' DeviceSwitchStressTests.
 *
 *   WINDOWS_E2E_DEVICE_ROUNDS  switches (default 60)
 *   WINDOWS_E2E_SEED           the schedule's seed (default: random, printed)
 */
async function stepDevices(ctx) {
  const { h, args } = ctx
  const rounds = Number(process.env.WINDOWS_E2E_DEVICE_ROUNDS) || 60
  let seed = Number(process.env.WINDOWS_E2E_SEED) || Math.floor(Math.random() * 2 ** 31)
  console.log(`\n  9. Devices: input and output switched during a call (seed ${seed}, ${rounds} switches)`)
  // mulberry32: a schedule a seed replays.
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = (list) => list[Math.floor(rnd() * list.length)]
  const peer = await h.join({ name: `dev${RUN}`, voice: 'bob', beforeGoto: NO_DENOISE })
  const app = ctx.launch({ name: `${ctx.name}dev${RUN}`, label: 'devices' })
  const src = { name: app.name, signature: [TONE_HZ], voice: 'mac' }
  try {
    const conn = await app.waitFor('connected', () => true, 45000)
    h.check('the devices app connects', !!conn, conn ? `session ${conn.session}` : app.stderr.slice(-3).join(' | '))
    await h.seesAll(peer, [app.name])
    await app.waitFor('user', (e) => e.name === peer.name, 15000)
    const before = await app.hears(BOB, args.settle)
    h.check(`before switching, the app hears ${peer.name}`, before.heard, fmt(before, BOB))

    app.send('devices')
    const devs = await app.next('devices', () => true, 5000)
    const listed = (kind) => app.lines.filter((e) => e.word === 'device' && e.kind === kind).map((e) => e.id)
    h.check('the app lists an input and an output', Number(devs?.inputs) >= 1 && Number(devs?.outputs) >= 1, devs?.line ?? 'no answer')
    // "default", each listed endpoint, and one that does not exist (the fallback).
    const gone = '{0.0.0.00000000}.{00000000-0000-0000-0000-00000000dead}'
    const inputs = ['default', ...new Set(listed('input')), gone]
    const outputs = ['default', ...new Set(listed('output')), gone]

    const mark = app.lines.length
    const t0 = Date.now()
    let lastIn = 'default'
    let lastOut = 'default'
    for (let i = 0; i < rounds; i++) {
      const k = rnd()
      const sent = app.lines.length
      if (k < 0.4) app.send(`device input ${(lastIn = pick(inputs))}`)
      else if (k < 0.8) app.send(`device output ${(lastOut = pick(outputs))}`)
      else app.send(`processing agc=${rnd() < 0.5 ? 'on' : 'off'}`)
      const g = rnd()
      if (g < 0.3) continue // back to back
      if (g < 0.6) await sleep(Math.floor(rnd() * 30))
      else if (g < 0.85) await app.waitFor(k < 0.8 ? 'devices' : 'audio-report', () => true, 10000, sent) // right after it was applied
      else await sleep(200 + Math.floor(rnd() * 400)) // audio flows a while
    }
    // Every command answered, the last picks kept.
    app.send('devices')
    const last = await app.next('devices', (e) => e.input === lastIn && e.output === lastOut, 30000)
    h.check(`the app took all ${rounds} switches and kept the last picks`, !!last, last?.line ?? `no devices line with input=${lastIn} output=${lastOut}`)
    console.log(`      ${rounds} switches in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    await sleep(1000)

    const stalls = app.lines.slice(mark).filter((e) => e.word === 'stall')
    h.check('no UI-thread stall while switching', stalls.length === 0, stalls.map((e) => e.line).slice(0, 2).join(' | ') || 'none')
    const reconnects = app.lines.slice(mark).filter((e) => e.word === 'connected' || (e.word === 'status' && e.phase !== 'connected'))
    h.check('the app stayed connected (no reconnect)', reconnects.length === 0, reconnects.map((e) => e.line).slice(0, 2).join(' | ') || 'connected')
    const h1 = await health(app)
    await sleep(1500)
    const h2 = await health(app)
    h.check('the app answers health, its UI thread keeping up', !!h2 && Number(h2.ui_ms) < 2000, h2?.line ?? 'no answer')
    h.check('its audio device still renders', !!h1 && !!h2 && Number(h2.renders) > Number(h1.renders),
      `renders ${h1?.renders} -> ${h2?.renders} in 1.5 s`)
    app.send('audio-report')
    const rep = await app.next('audio-report', () => true, 5000)
    h.check('the audio engine runs, with no error', rep?.running === '1' && rep?.error === '-', rep?.line ?? 'no answer')

    const after = await app.hears(BOB, args.settle)
    h.check(`after switching, the app hears ${peer.name}`, after.heard, fmt(after, BOB))
    const heard = await h.hearPeer(peer, src, args.settle)
    h.check(`after switching, ${peer.name} hears the app`, heard.heard, `ratio ${heard.ratio.toFixed(1)}`)
    await app.screenshot('devices-after-switching')
  } finally {
    await peer.close()
  }
  const q = await app.quit()
  h.check('the devices app quits cleanly on "quit"', q.code === 0, `exit ${q.code ?? q.signal}`)
}

async function main() {
  if (process.env.WINDOWS_GATE !== '1') {
    console.log('SKIP: the Windows end-to-end suite needs the mumble-neo-win VM (WINDOWS_GATE=1)')
    process.exit(2)
  }
  let vm
  try {
    vm = new WindowsVm()
    await vm.ps('exit 0', { timeout: 30000 })
  } catch (e) {
    console.log(`SKIP: the Windows VM does not answer (${e.message})`)
    process.exit(2)
  }
  const exists = await vm.ps(`if (Test-Path '${vm.app}') { 'yes' } else { 'no' }`)
  if (!exists.includes('yes')) {
    console.error(`SKIP: ${vm.app} does not exist in the VM; run: make windows WINDOWS_LANE=${vm.lane}`)
    process.exit(2)
  }
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: e2e-voice needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const names = (process.env.WINDOWS_E2E_STEPS?.split(',').map((s) => s.trim()).filter(Boolean)) ?? STEPS
  const unknown = names.filter((n) => !ALL[n])
  if (unknown.length) throw new Error(`unknown WINDOWS_E2E_STEPS: ${unknown.join(', ')} (have ${Object.keys(ALL).join(', ')})`)
  await vm.reset()
  // Nothing of this run stays up in the VM, however it ends.
  const stopLeftovers = () =>
    vm.ps(`Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${vm.app.replace(/'/g, "''")}' } | Stop-Process -Force; exit 0`).catch(() => undefined)
  try {
    await runNativeSuite({
      h,
      args,
      ctl,
      transport: () => new RemoteTcp(vm),
      prefix: 'windows',
      name: 'win',
      title: `Windows app e2e against ${h.url} (app in the VM at ${vm.ip}: ${vm.app}; steps ${names.join(', ')})`,
      steps: names.map((n) => ALL[n]),
      pass: 'the Windows app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, and recovers from a server restart',
      after: stopLeftovers,
    })
  } catch (e) {
    await stopLeftovers()
    throw e
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
