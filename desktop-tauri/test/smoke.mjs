/**
 * Tauri desktop app smoke suite: the real app (desktop-tauri/) against a real server.
 *
 * Run through web/integration/run.sh (make desktop-tauri-test), which starts
 * server/bin/mumble-neo on a free port (DESKTOP_TAURI_TEST_PORT pins one) with
 * its own data dir and hands this script --url. The app is the debug build
 * (make desktop-tauri: target/debug/mumble-neo-desktop), or DESKTOP_TAURI_APP
 * (a bundled build's executable, e.g. target/release/bundle/macos/Mumble
 * Neo.app/Contents/MacOS/mumble-neo-desktop), with a fresh settings directory.
 *
 * Playwright cannot drive WKWebView (nor WebKitGTK inside a Tauri window), so
 * the app runs in test mode (src/testmode.rs): MUMBLE_NEO_DESKTOP_TEST_RECORD
 * names a file it appends JSON lines to (page loads, the picker, servers
 * opened, and the page's own reports: location, title, the join form), and
 * "quit" on its stdin makes it exit cleanly.
 *
 *   1. first launch, no server: the picker shows, with window.neoPicker and no
 *      window.neoDesktop; nothing is opened; quitting exits 0;
 *   2. MUMBLE_NEO_DESKTOP_SERVER: the server is opened (and saved as the last
 *      one, without the picker); its self-signed certificate is asked about once
 *      (trust on first use; MUMBLE_NEO_DESKTOP_TOFU=yes answers, debug builds
 *      only) and pinned; the record shows the server's origin loaded, the web
 *      client reached its join screen, with window.neoDesktop and no
 *      window.neoPicker; camera video (test/camera-probe.js through
 *      MUMBLE_NEO_DESKTOP_TEST_CAMERA): VP9 encode and decode as the client configures
 *      them, a real VP9 round trip, and getUserMedia({video}) granted for the chosen
 *      origin (a machine with no camera passes that step with a note;
 *      DESKTOP_TAURI_CAMERA=codecs skips it, =0 skips the probe); microphone
 *      switching (test/audio-probe.js through MUMBLE_NEO_DESKTOP_TEST_AUDIO): the
 *      microphone reopened round the device list and back-to-back, each a live
 *      track on the device asked for, nothing left live, granted for the chosen
 *      origin only, and what the web view offers for the speaker (setSinkId),
 *      reported (no microphone: a note; DESKTOP_TAURI_AUDIO=0 skips it);
 *      quitting exits 0;
 *   3. relaunch with no variable: straight to the last server, no second
 *      question, the page loads again.
 *
 * A release build (DESKTOP_TAURI_APP) always asks with a real dialog, which
 * nothing here can click: step 2 then needs the question answered by hand.
 * Not covered yet: the bridge's calls, the walls, a changed certificate.
 *
 * Exit status: 0 passed, 1 failed, 2 nothing to test (no app build, no server,
 * no display).
 *
 * Usage: make desktop-tauri-test   (or: node desktop-tauri/test/smoke.mjs --url https://host:port/)
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const url = new URL(flag('url', process.env.E2E_URL ?? 'https://127.0.0.1:8443/'))
// run.sh passes --timeout 45000 for browser suites; a page here loads in seconds.
const timeout = Math.min(Number(flag('timeout', 20000)), 20000)
const address = url.host
const origin = url.origin

const failures = []
function check(label, ok, detail = '') {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!ok) failures.push(label)
  return ok
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const exe = process.env.DESKTOP_TAURI_APP ? path.resolve(process.env.DESKTOP_TAURI_APP) : path.join(root, 'target', 'debug', 'mumble-neo-desktop' + (process.platform === 'win32' ? '.exe' : ''))
if (!fs.existsSync(exe)) {
  console.error(`SKIP: ${exe} does not exist; run: make desktop-tauri`)
  process.exit(2)
}
if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.error('SKIP: no display (run it under xvfb-run, as make desktop-tauri-test does when xvfb-run is installed)')
  process.exit(2)
}
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
try {
  const res = await fetch(new URL('healthz', url), { signal: AbortSignal.timeout(3000) })
  if (!res.ok) throw new Error(`status ${res.status}`)
} catch (err) {
  console.error(`SKIP: nothing answering at ${url} (${err.cause?.code ?? err.message})`)
  process.exit(2)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mumble-neo-desktop-tauri-'))
const userData = path.join(work, 'settings')
const configFile = path.join(userData, 'mumble-neo-desktop.json')
const readConfig = () => {
  try {
    return JSON.parse(fs.readFileSync(configFile, 'utf8'))
  } catch {
    return null
  }
}

let runs = 0
/** Starts the app in test mode; returns its handle and a reader for its record. */
function launch(env = {}) {
  const record = path.join(work, `record-${++runs}.jsonl`)
  const child = spawn(exe, [], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MUMBLE_NEO_DESKTOP_TEST_RECORD: record,
      MUMBLE_NEO_DESKTOP_USER_DATA: userData,
      MUMBLE_NEO_DESKTOP_SERVER: '',
      // The trust-on-first-use question, answered yes (debug builds only: trust.rs).
      MUMBLE_NEO_DESKTOP_TOFU: 'yes',
      ...env,
    },
  })
  const output = []
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => output.push(String(d)))
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const events = (kind) => {
    let lines = []
    try {
      lines = fs.readFileSync(record, 'utf8').split('\n').filter(Boolean)
    } catch {}
    return lines.map((l) => JSON.parse(l)).filter((e) => !kind || e.kind === kind)
  }
  return { child, record, output, exited, events }
}

async function waitFor(fn, within = timeout, every = 150) {
  const deadline = Date.now() + within
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined)
    if (v) return v
    if (Date.now() > deadline) return v
    await sleep(every)
  }
}

/** Asks the app to quit (stdin) and checks it exits cleanly and promptly. */
async function quit(app, label) {
  const t0 = Date.now()
  app.child.stdin.write('quit\n')
  const res = await Promise.race([app.exited, sleep(10000).then(() => null)])
  if (!res) app.child.kill('SIGKILL')
  check(`${label}: quitting exits cleanly`, res?.code === 0, res ? `code ${res.code}${res.signal ? `, signal ${res.signal}` : ''}, ${Date.now() - t0} ms` : 'still running after 10 s (killed)')
  check(`${label}: the quit went through the app`, app.events('quit').length === 1)
}

// The page loaded but its scripts stopped before the load event: on macOS that is
// almost always WebKit asking the login keychain for its WebCrypto master key.
// The item's ACL names the binary that created it, so every re-signed build
// (each cargo build) is asked again, and the page waits on the answer.
const stalled =
  '   (stalled before the load event: on macOS, look for a keychain prompt "mumble-neo-desktop wants to access key … WebCrypto Master Key". ' +
  'Answer it with Always Allow for this binary, then re-run the suite without rebuilding: web/integration/run.sh with E2E_TARGET=../../desktop-tauri/test/smoke.mjs)'

/** The trust events (trust.rs: "ask address=… fingerprint=…", …), optionally of one kind. */
const trustEvents = (app, kind) => app.events('trust').map((e) => e.event).filter((s) => !kind || s.startsWith(`${kind} `))

const fromOrigin = (e) => {
  try {
    return new URL(e.report?.href ?? e.url).origin === origin
  } catch {
    return false
  }
}

// Camera video: DESKTOP_TAURI_CAMERA=1 (the default) probes codecs and the
// camera, =codecs skips getUserMedia, =0 skips the probe.
const cameraMode = { 0: '', codecs: 'codecs' }[process.env.DESKTOP_TAURI_CAMERA ?? '1'] ?? '1'

/**
 * Step 2's camera probe (test/camera-probe.js, run by test mode on the server's
 * page): the VP9 configurations the web client asks for, a real VP9 round trip,
 * the frame sources and OffscreenCanvas it needs, and getUserMedia. A machine with
 * no camera (the Tart VM) passes the getUserMedia step with a note.
 */
async function cameraChecks(app) {
  const ev = await waitFor(() => app.events('page').find((e) => fromOrigin(e) && e.report?.camera), 45000)
  const cam = ev?.report.camera
  if (!check('the camera probe reports back', Boolean(cam))) return
  console.log(`   camera probe: ${JSON.stringify(cam)}`)
  if (cam.error) {
    check('the camera probe ran to the end', false, cam.error)
    return
  }
  const e = cam.encoder ?? {}
  check('VideoEncoder takes VP9 (vp09.00.10.08) at 360p and 720p, realtime', e.p360 === true && e.p720 === true, JSON.stringify({ p360: e.p360, p720: e.p720 }))
  console.log(`   (info: L1T3 ${e.p360L1T3}/${e.p720L1T3}, prefer-hardware ${JSON.stringify(e.preferHardware)}, prefer-software ${JSON.stringify(e.preferSoftware)}, H.264 ${JSON.stringify(e.h264)}; decoder prefer-hardware ${JSON.stringify(cam.decoder?.preferHardware)}, prefer-software ${JSON.stringify(cam.decoder?.preferSoftware)})`)
  check('VideoDecoder takes VP9', cam.decoder?.vp9 === true, JSON.stringify(cam.decoder?.vp9))
  const api = cam.api ?? {}
  check('frames can be taken off a camera track (MediaStreamTrackProcessor or requestVideoFrameCallback)', api.MediaStreamTrackProcessor || api.requestVideoFrameCallback, JSON.stringify(api))
  check('cameras can be drawn off the main thread (OffscreenCanvas)', api.offscreenCanvas === true)
  const rt = cam.roundTrip ?? {}
  check(
    'a VP9 round trip works: 15 frames in, at least 8 encoded (keyframe first), all decoded, colours kept',
    rt.ok === true,
    JSON.stringify({ chunks: rt.chunks, keyFirst: rt.keyFirst, bytes: rt.bytes, encodeMs: rt.encodeMs, decoded: rt.decoded, got: rt.got, error: rt.error }),
  )
  if (cameraMode !== '1') return
  const gum = cam.getUserMedia ?? {}
  const media = trustEvents(app, 'media-capture')
  if (gum.ok) {
    check('getUserMedia opens the camera on the chosen origin', true, `${gum.label} ${JSON.stringify(gum.settings)}`)
    check('…which the walls granted (media-capture granted=true)', media.some((m) => m.includes('granted=true')), JSON.stringify(media))
    check('…and a camera frame encodes as a VP9 keyframe', gum.frame?.key === true && gum.frame.bytes > 0, JSON.stringify(gum.frame))
  } else if (gum.name === 'NotFoundError' || gum.name === 'OverconstrainedError') {
    console.log(`   note: no camera on this machine (getUserMedia: ${gum.name}, ${gum.cameras ?? '?'} video inputs listed), so opening one is not checked`)
  } else {
    check('getUserMedia opens the camera on the chosen origin', false, `${gum.name}: ${gum.message}; media-capture: ${JSON.stringify(media)}`)
  }
}

// Microphone switching: DESKTOP_TAURI_AUDIO=1 (the default) runs the probe, =0 skips it.
const audioMode = process.env.DESKTOP_TAURI_AUDIO === '0' ? '' : '1'

/**
 * Step 2's audio probe (test/audio-probe.js, run by test mode on the server's
 * page, after the camera probe): what a device switch does underneath, in the
 * app's web view and through its media-capture delegate. The microphone
 * stopped and opened again round the device list (by id) and back to the
 * default, several rounds, then several opened back-to-back with the last one
 * kept: every open gives a live track on the device asked for, nothing is left
 * live, and the delegate granted only the chosen origin. The speaker side is
 * reported, not checked: whether the web view has setSinkId at all (the web
 * client offers only Default without it) and what it answers outside a user
 * gesture are WebKit's, and the client handles both. A machine with no
 * microphone passes with a note.
 */
async function audioChecks(app) {
  const ev = await waitFor(() => app.events('page').find((e) => fromOrigin(e) && e.report?.audio), 60000)
  const au = ev?.report.audio
  if (!check('the audio probe reports back', Boolean(au))) return
  console.log(`   audio probe: ${JSON.stringify(au)}`)
  if (au.error) {
    check('the audio probe ran to the end', false, au.error)
    return
  }
  if (!au.api?.getUserMedia || !au.api?.enumerateDevices) {
    check('the web view has getUserMedia and enumerateDevices', false, JSON.stringify(au.api))
    return
  }
  const media = trustEvents(app, 'media-capture')
  if (au.first?.error) {
    if (au.first.error.name === 'NotFoundError' || au.first.error.name === 'OverconstrainedError') {
      console.log(`   note: no microphone on this machine (getUserMedia: ${au.first.error.name}, ${au.before?.inputs ?? '?'} inputs listed), so switching is not checked`)
      return
    }
    check('getUserMedia opens the microphone on the chosen origin', false, `${au.first.error.name}: ${au.first.error.message}; media-capture: ${JSON.stringify(media)}`)
    return
  }
  check('getUserMedia opens the microphone on the chosen origin', au.first?.state === 'live', JSON.stringify(au.first))
  // The record's origin is WebKit's: scheme://host:port, port 0 for the default.
  const ours = media.filter((m) => m.includes(`origin=${url.protocol}//${url.hostname}:`))
  check(
    '…which the walls granted (media-capture granted=true for the microphone), and never refused the chosen origin',
    media.some((m) => / kind=[12] granted=true/.test(m)) && !ours.some((m) => m.includes('granted=false')),
    JSON.stringify(media),
  )
  console.log(`   (the delegate was asked ${media.filter((m) => / kind=[12] /.test(m)).length} time(s) for the microphone over ${1 + (au.switches?.done ?? 0) + (au.burst?.order ?? 0)} opens)`)
  const inputs = au.inputs ?? []
  check('enumerateDevices lists the microphones with labels and ids once granted', inputs.length > 0 && inputs.every((l) => l !== '(no label)' && l !== '(no id)'), JSON.stringify(inputs))
  const sw = au.switches ?? {}
  check(
    'the microphone stopped and opened again round the list and back to the default, every time a live track on the device asked for',
    sw.done >= 4 && sw.ok === sw.done,
    JSON.stringify(sw),
  )
  const b = au.burst ?? {}
  check('several opened back-to-back all open, and the last one kept is live', b.order > 0 && b.opened === b.order && b.kept?.state === 'live', JSON.stringify(b))
  check('nothing else is left holding the microphone, and every track ends when stopped', au.leftLive === 0 && au.allEnded === true, JSON.stringify({ leftLive: au.leftLive, allEnded: au.allEnded }))
  const s = au.sink ?? {}
  const can = au.api.audioContextSetSinkId || au.api.mediaElementSetSinkId
  console.log(
    `   speaker choice here: AudioContext.setSinkId ${au.api.audioContextSetSinkId ? 'yes' : 'no'}, <audio>.setSinkId ${au.api.mediaElementSetSinkId ? 'yes' : 'no'}, ${au.outputs?.length ?? 0} speaker(s) listed ${JSON.stringify(au.outputs ?? [])}; outside a gesture: ${JSON.stringify(s)}` +
      (can ? '' : ' (no setSinkId: the web client offers only Default for the speaker)'),
  )
}

let current = null
async function main() {
  console.log(`desktop-tauri smoke test: ${path.relative(process.cwd(), exe) || exe} against ${origin} (settings ${userData})`)

  // --- 1. first launch, no server: the picker ------------------------------------------
  current = launch()
  let app = current
  const started = await waitFor(() => app.events('started')[0])
  check('the app starts in test mode with the settings directory asked for', started?.configDir === userData, started ? started.configDir : `no record; output: ${app.output.join('').slice(-300)}`)
  const shown = await waitFor(() => app.events('picker-shown')[0])
  check('first launch shows the server picker', Boolean(shown), shown?.url)
  const report = await waitFor(() => app.events('page').find((e) => e.report?.pickerForm))
  check('the picker page reports back (its form is there)', Boolean(report), report ? `${report.report.href} "${report.report.title}"` : '')
  check(
    'the picker has window.neoPicker and no window.neoDesktop',
    report?.report.neoPicker === 'object' && report?.report.neoDesktop === 'undefined',
    report ? `neoPicker ${report.report.neoPicker}, neoDesktop ${report.report.neoDesktop}` : '',
  )
  const settled = await waitFor(() => app.events('page').filter((e) => e.report?.pickerForm && e.report.readyState === 'complete').at(-1))
  const broken = settled?.report.brokenImages
  check('the picker has no broken images (its logo loads)', Array.isArray(broken) && broken.length === 0, JSON.stringify(broken ?? null))
  check('no server was opened', app.events('server-opened').length === 0)
  await quit(app, 'picker')
  current = null

  // --- 2. MUMBLE_NEO_DESKTOP_SERVER opens the server --------------------------------------
  current = launch({ MUMBLE_NEO_DESKTOP_SERVER: address, MUMBLE_NEO_DESKTOP_TEST_CAMERA: cameraMode, MUMBLE_NEO_DESKTOP_TEST_AUDIO: audioMode })
  app = current
  const opened = await waitFor(() => app.events('server-opened')[0])
  check('MUMBLE_NEO_DESKTOP_SERVER opens that server', opened?.address === address && opened?.origin === origin, JSON.stringify(opened ?? null))
  check('…without showing the picker', app.events('picker-shown').length === 0 && app.events('picker').length === 0, JSON.stringify(app.events('picker').map((e) => e.notice)))
  const config = await waitFor(() => readConfig()?.last === address && readConfig())
  check('…and saves it as the last server', config?.last === address && config?.servers?.[0]?.address === address, JSON.stringify(config ? { last: config.last, servers: config.servers?.map((s) => s.address) } : null))

  const loaded = await waitFor(() => app.events('page-load').find((e) => e.event === 'finished' && fromOrigin(e)))
  const loads = app.events('page-load').filter(fromOrigin)
  check('the record shows the server origin loaded', Boolean(loaded), loaded ? loaded.url : `page loads from ${origin}: ${loads.length ? loads.map((e) => e.event).join(', ') : 'none'}`)
  const asks = trustEvents(app, 'ask')
  check('the self-signed page certificate was asked about once', asks.length === 1 && asks[0].includes(`address=${address}`), JSON.stringify(asks))
  const fingerprint = /fingerprint=(\S+)/.exec(asks[0] ?? '')?.[1]
  const pinned = readConfig()?.pins?.[address]
  check('…and its fingerprint is pinned in the settings file', Boolean(pinned) && pinned === fingerprint, String(pinned))
  const page = await waitFor(() => app.events('page').find((e) => fromOrigin(e) && (e.report.joinForm || e.report.workspace)))
  check('the web client reaches its join screen', Boolean(page), page ? `"${page.report.title}" ${page.report.joinForm ? 'join form' : 'workspace'}` : '')
  check(
    'the server page has window.neoDesktop and no window.neoPicker',
    page?.report.neoDesktop === 'object' && page?.report.neoPicker === 'undefined',
    page ? `neoDesktop ${page.report.neoDesktop}, neoPicker ${page.report.neoPicker}` : '',
  )
  if (!loaded || !page) {
    const last = app.events('page').at(-1)?.report
    console.log(`   (last page report: ${JSON.stringify(last ?? null)}; picker notices: ${JSON.stringify(app.events('picker').map((e) => e.notice?.text))}; trust: ${JSON.stringify(trustEvents(app))})`)
    if (loaded && last && last.readyState !== 'complete') console.log(stalled)
  }
  if (cameraMode) await cameraChecks(app)
  if (audioMode) await audioChecks(app)
  await quit(app, 'server')
  current = null

  // --- 3. relaunch: straight to the last server ---------------------------------------------
  current = launch()
  app = current
  const again = await waitFor(() => app.events('server-opened')[0])
  check('relaunch with no variable opens the last server', again?.address === address, JSON.stringify(again ?? null))
  const back = await waitFor(() => app.events('page').find((e) => fromOrigin(e) && (e.report.joinForm || e.report.workspace)))
  check('…and its page loads again', Boolean(back), back ? `"${back.report.title}"` : '')
  if (!back && app.events('page').at(-1)?.report.readyState !== 'complete') console.log(stalled)
  check('…without showing the picker', app.events('picker-shown').length === 0)
  check('…without asking about the certificate again', trustEvents(app, 'ask').length === 0, JSON.stringify(trustEvents(app)))
  await quit(app, 'relaunch')
  current = null
}

try {
  await main()
} catch (err) {
  check('the suite ran to the end', false, String(err?.stack ?? err))
} finally {
  if (current) {
    console.log(`   app record: ${JSON.stringify(current.events())}`)
    console.log(`   app output: ${current.output.join('').slice(-1000)}`)
    current.child.kill('SIGKILL')
  }
  fs.rmSync(work, { recursive: true, force: true })
}
console.log('')
if (failures.length === 0) {
  console.log(`  PASS: the Tauri app shows the picker, opens the server it is given, trusts and pins its certificate once, loads the web client${cameraMode ? ' (which can encode and decode VP9 camera video)' : ''}, remembers it and quits cleanly`)
  process.exit(0)
}
console.log(`  FAIL: ${failures.length} check(s) failed:`)
for (const f of failures) console.log(`    - ${f}`)
process.exit(1)
