#!/usr/bin/env node
/**
 * Screenshots of the Android app (android/, docs/android.md) in the demo
 * scene (scene.mjs, docs/screenshots.md), for the dist page's Android tab:
 *
 *   docs/shots/android/call.png      Game night, Ana talking, no chat yet
 *   docs/shots/android/chat.png      the same, after the conversation
 *   docs/shots/android/settings.png  the page's Settings (Voice)
 *
 * Usage: node scripts/shots/android.mjs [--port 18473] [--scene-url URL]
 *                                       [--out DIR] [--keep]
 *
 * What it does, unattended:
 *   1. starts its own scene on --port (SHOTS_PORT), or attaches to a running
 *      one with --scene-url (its control URL or its page URL);
 *   2. builds the debug APK (android/scripts/gradle.sh --no-daemon
 *      assembleDebug, so no Gradle daemon stays behind);
 *   3. creates the AVD `mumble-neo-shots` (Pixel 7, 1080x2400, the installed
 *      android-36 google_apis arm64 image, a hardware keyboard so the soft
 *      one never opens) if it is missing, and boots it headless (-no-window
 *      -no-audio -no-boot-anim -gpu host) on the first free console port
 *      from 5560 up. Nothing can be heard on the host;
 *   4. light theme, display size 400 dpi (one step under the Pixel 7's 420,
 *      so the whole conversation fits), animations off, Android's demo mode
 *      (full battery, Wi-Fi only, no notification icons; the clock is set to
 *      the device's own time before each picture so it agrees with the chat
 *      timestamps), the microphone privacy chip off (device_config, which
 *      needs `adb root`: the google_apis image allows it);
 *   5. installs the APK on a cleared app, grants microphone and
 *      notifications with `pm grant`, opens mumble-neo://10.0.2.2:<port>,
 *      checks the fingerprint in the trust-on-first-use dialog against the
 *      scene's and taps "Trust and connect" (uiautomator) before any picture;
 *   6. drives the page in the WebView with Playwright's Android support
 *      (web/node_modules, `_android`: it forwards the debug build's
 *      webview_devtools_remote socket; plain connectOverCDP fails on a
 *      WebView with "Browser context management is not supported"): joins as
 *      Sam, enters Game night from the channel drawer, opens Settings > Voice;
 *      a constructed style sheet (CSP-proof) hides toasts and the caret;
 *   7. captures with `adb exec-out screencap -p`, then pngquant/oxipng if
 *      installed;
 *   8. stops the emulator and deletes the AVD (`avdmanager delete avd`), and
 *      the scene if it started it. With --keep the emulator and the AVD stay
 *      and the next run reuses that emulator (for iterating); stop it with
 *      `adb -s emulator-<port> emu kill`, then `avdmanager delete avd -n
 *      mumble-neo-shots`.
 *
 * The microphone: the emulator's is a steady synthetic tone (about -22 dBFS)
 * even with -no-audio. It is blocked with Android's microphone privacy switch
 * for call and chat (Sam not talking), after the page opened it so no
 * "unblock" dialog shows, and let through for Settings (the live level).
 *
 * The address: 10.0.2.2:<port> is in none of the three pictures (the phone
 * layout shows the server's name); Settings opens on Profile, which shows it
 * as "Default server", so the script moves to Voice before the picture.
 *
 * Environment: ANDROID_HOME (default ~/Library/Android/sdk; it must hold
 * emulator, platform-tools, cmdline-tools/latest and the android-36
 * google_apis arm64 image) and JAVA_HOME (default /usr/libexec/java_home).
 * `make android-sdk` is not enough: it installs no emulator or system image.
 *
 * Cost: about two minutes with a cold emulator; the emulator is the bulk of
 * the memory (a few GB resident).
 */
import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { _android } = await import(join(ROOT, 'web/node_modules/playwright/index.mjs')).catch(() => {
  console.error('android: Playwright is not installed; run: cd web && npm ci')
  process.exit(2)
})

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const KEEP = process.argv.includes('--keep')
const OUT = resolve(flag('out', join(ROOT, 'docs/shots/android')))
const AVD = 'mumble-neo-shots'
const IMAGE = 'system-images;android-36;google_apis;arm64-v8a'
const DEVICE = 'pixel_7'
const PKG = 'org.thenets.mumbleneo.debug'
const APK = join(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk')
const TIMEOUT = 30000
const LAST_LINE = 'Ready when you are!'

const SDK = process.env.ANDROID_HOME || join(homedir(), 'Library/Android/sdk')
const ENV = { ...process.env, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK }
if (!ENV.JAVA_HOME) ENV.JAVA_HOME = execFileSync('/usr/libexec/java_home', { encoding: 'utf8' }).trim()
const ADB = join(SDK, 'platform-tools/adb')
const EMULATOR = join(SDK, 'emulator/emulator')
const AVDMANAGER = join(SDK, 'cmdline-tools/latest/bin/avdmanager')
const AVD_HOME = process.env.ANDROID_AVD_HOME || join(homedir(), '.android/avd')

let sceneProc = null
let emuProc = null
let serial = null
let device = null

const log = (msg) => console.log(`android: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
}
const adb = (...args) => run(ADB, ['-s', serial, ...args])
const sh = (cmd) => adb('shell', cmd)

async function until(what, fn, timeout = TIMEOUT, every = 500) {
  const end = Date.now() + timeout
  for (;;) {
    let v
    try {
      v = await fn()
    } catch {
      v = undefined
    }
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

// --- the scene ------------------------------------------------------------------------

function startScene(port) {
  return new Promise((res, rej) => {
    sceneProc = spawn(process.execPath, [join(ROOT, 'scripts/shots/scene.mjs'), '--port', String(port)], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    sceneProc.on('exit', (code) => rej(new Error(`the scene exited (${code}) before it was ready`)))
    createInterface({ input: sceneProc.stdout }).on('line', (line) => {
      if (line.startsWith('SCENE READY ')) res(JSON.parse(line.slice('SCENE READY '.length)))
      else if (process.env.SHOTS_VERBOSE) console.log(`  ${line}`)
    })
  })
}

async function attachScene(url) {
  const u = new URL(url)
  const ctl = u.protocol === 'https:' ? `http://127.0.0.1:${Number(u.port) + 1}/` : u.href
  const r = await fetch(new URL('info', ctl))
  if (!r.ok) throw new Error(`${ctl}info answered ${r.status}`)
  return r.json()
}

async function control(info, path) {
  const r = await fetch(new URL(path, info.control), { signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  await r.text()
}

// --- the emulator ---------------------------------------------------------------------

function devices() {
  return run(ADB, ['devices'])
    .split('\n')
    .slice(1)
    .map((l) => l.split('\t')[0])
    .filter((s) => s.startsWith('emulator-'))
}

function avdName(s) {
  try {
    return run(ADB, ['-s', s, 'emu', 'avd', 'name']).split('\n')[0].trim()
  } catch {
    return ''
  }
}

function portFree(port) {
  return new Promise((r) => {
    const srv = net.createServer()
    srv.once('error', () => r(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => r(true)))
  })
}

function ensureAvd() {
  if (existsSync(join(AVD_HOME, `${AVD}.ini`))) return
  log(`creating the AVD ${AVD} (${DEVICE}, ${IMAGE})`)
  run(AVDMANAGER, ['create', 'avd', '-n', AVD, '-k', IMAGE, '-d', DEVICE], { input: 'no\n', stdio: ['pipe', 'pipe', 'pipe'] })
  // No skin frame, no host audio either way.
  const cfg = join(AVD_HOME, `${AVD}.avd/config.ini`)
  const text = readFileSync(cfg, 'utf8')
    .replace(/^showDeviceFrame=.*$/m, 'showDeviceFrame=no')
    .replace(/^hw\.audioInput=.*$/m, 'hw.audioInput=no')
    .replace(/^hw\.audioOutput=.*$/m, 'hw.audioOutput=no')
    // A hardware keyboard: the soft one never opens over a picture.
    .replace(/^hw\.keyboard=.*$/m, 'hw.keyboard=yes')
  writeFileSync(cfg, text)
}

async function bootEmulator() {
  // An emulator of ours left running by --keep is reused.
  for (const s of devices()) {
    if (avdName(s) === AVD) {
      serial = s
      log(`reusing the running ${AVD} on ${s}`)
      return
    }
  }
  ensureAvd()
  const taken = new Set(devices().map((s) => Number(s.slice('emulator-'.length))))
  let port = 0
  for (let p = 5560; p <= 5680; p += 2) {
    if (!taken.has(p) && (await portFree(p)) && (await portFree(p + 1))) {
      port = p
      break
    }
  }
  if (!port) throw new Error('no free emulator console port in 5560-5680')
  serial = `emulator-${port}`
  log(`booting ${AVD} headless on ${serial}`)
  // Its output goes to a file, not a pipe, so --keep can leave it running
  // without holding this process open.
  const logPath = join(tmpdir(), `${AVD}-${port}.log`)
  const logFd = openSync(logPath, 'w')
  emuProc = spawn(
    EMULATOR,
    ['-avd', AVD, '-port', String(port), '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-gpu', 'host'],
    { env: ENV, stdio: ['ignore', logFd, logFd], detached: KEEP },
  )
  closeSync(logFd)
  if (KEEP) emuProc.unref()
  const tail = () => {
    try {
      return readFileSync(logPath, 'utf8').slice(-2000)
    } catch {
      return ''
    }
  }
  await until('the emulator to boot', () => {
    if (emuProc.exitCode !== null) throw new Error(`the emulator exited (${emuProc.exitCode}): ${tail()}`)
    return sh('getprop sys.boot_completed').trim() === '1'
  }, 240000, 2000).catch((e) => {
    if (emuProc.exitCode !== null) throw new Error(`the emulator exited (${emuProc.exitCode}): ${tail()}`)
    throw e
  })
}

async function stopEmulator() {
  if (!serial) return
  if (KEEP) {
    log(`--keep: ${serial} (${AVD}) stays up; stop it with: adb -s ${serial} emu kill`)
    return
  }
  try {
    run(ADB, ['-s', serial, 'emu', 'kill'])
  } catch {
    // already gone
  }
  if (emuProc) {
    await new Promise((r) => {
      if (emuProc.exitCode !== null) return r()
      const t = setTimeout(() => {
        emuProc.kill('SIGKILL')
        r()
      }, 30000)
      emuProc.on('exit', () => {
        clearTimeout(t)
        r()
      })
    })
  } else {
    await until('the emulator to stop', () => !devices().includes(serial), 30000).catch(() => undefined)
  }
  try {
    run(AVDMANAGER, ['delete', 'avd', '-n', AVD])
    log(`stopped the emulator and deleted the AVD ${AVD}`)
  } catch (e) {
    console.error(`android: could not delete the AVD ${AVD}: ${e.stderr ?? e}`)
  }
}

/** Light theme, demo-mode status bar, no privacy chip, no animations, screen on. */
async function prepareDevice() {
  // root only for the privacy chip's device_config flag; adbd restarts.
  try {
    run(ADB, ['-s', serial, 'root'])
    await sleep(1500)
    run(ADB, ['-s', serial, 'wait-for-device'])
  } catch {
    // a user build: the chip may show while the page holds the microphone
  }
  const cmds = [
    'cmd uimode night no',
    'settings put global window_animation_scale 0',
    'settings put global transition_animation_scale 0',
    'settings put global animator_duration_scale 0',
    'svc power stayon true',
    'input keyevent KEYCODE_WAKEUP',
    'wm dismiss-keyguard',
    // First boot syncs device_config from its defaults and would undo the flag.
    'device_config set_sync_disabled_for_tests persistent',
    'device_config put privacy camera_mic_icons_enabled false',
    'device_config put privacy location_indicators_enabled false',
    'settings put global sysui_demo_allowed 1',
    'settings put secure show_ime_with_hard_keyboard 0',
    'cmd sensor_privacy disable 0 microphone',
    // Display size one step smaller than the Pixel 7's 420: the whole
    // conversation fits under the people strip.
    'wm density 400',
  ]
  for (const c of cmds) {
    try {
      sh(c)
    } catch (e) {
      log(`(ignored) ${c}: ${String(e.stderr ?? e).trim().split('\n')[0]}`)
    }
  }
  const demo = (cmd, extras = {}) =>
    sh(`am broadcast -a com.android.systemui.demo -e command ${cmd} ${Object.entries(extras).map(([k, v]) => `-e ${k} ${v}`).join(' ')}`)
  demo('exit') // a reused emulator: start from a clean demo state
  demo('enter')
  demo('battery', { level: 100, plugged: 'false', powersave: 'false' })
  // Wi-Fi only: the emulator's mobile icon shows "3G", tinted for a dark bar.
  demo('network', { wifi: 'show', level: 4, fully: 'true' })
  demo('network', { mobile: 'hide' })
  demo('network', { airplane: 'hide' })
  demo('notifications', { visible: 'false' })
  demo('status', { bluetooth: 'hide', location: 'hide', alarm: 'hide', sync: 'hide', tty: 'hide', eri: 'hide', mute: 'hide', speakerphone: 'hide', zen: 'hide', volume: 'hide' })
}

// --- the app --------------------------------------------------------------------------

function buildApk() {
  log('building the debug APK')
  const r = spawnSync(join(ROOT, 'android/scripts/gradle.sh'), ['-q', 'assembleDebug'], {
    env: { ...ENV, GRADLE_FLAGS: '--no-daemon' },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  if (r.status !== 0) throw new Error(`the APK build failed (${r.status})`)
}

function uiNodes() {
  sh('uiautomator dump /sdcard/shots-ui.xml')
  const xml = sh('cat /sdcard/shots-ui.xml')
  return [...xml.matchAll(/<node [^>]*?text="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)].map((m) => ({
    text: m[1],
    x: (Number(m[2]) + Number(m[4])) >> 1,
    y: (Number(m[3]) + Number(m[5])) >> 1,
  }))
}

async function openApp(info) {
  try {
    sh(`pm clear ${PKG}`)
  } catch {
    // not installed yet
  }
  log('installing the APK')
  adb('install', '-r', '-g', APK)
  for (const p of ['RECORD_AUDIO', 'POST_NOTIFICATIONS']) sh(`pm grant ${PKG} android.permission.${p}`)
  // The camera stays refused: no picture needs it, and nothing asks for it.
  sh(`am start -W -a android.intent.action.VIEW -d mumble-neo://10.0.2.2:${info.port} ${PKG}`)
  // The trust-on-first-use dialog for the scene's self-signed certificate.
  const trust = await until('the certificate prompt', () => uiNodes().find((n) => n.text === 'Trust and connect'), 60000, 1000)
  const fp = uiNodes().find((n) => n.text.includes('SHA-256'))?.text ?? ''
  if (info.certSha256 && !fp.includes(info.certSha256)) throw new Error(`the prompt shows another certificate than the scene's ${info.certSha256}`)
  sh(`input tap ${trust.x} ${trust.y}`)
  await until('the prompt to close', () => !uiNodes().some((n) => n.text === 'Trust and connect'), 15000)
  log('accepted the certificate')

  const all = await _android.devices()
  device = all.find((d) => d.serial() === serial)
  if (!device) throw new Error(`Playwright does not see ${serial}`)
  const wv = await device.webView({ pkg: PKG }, { timeout: 60000 })
  const page = await wv.page()
  page.setDefaultTimeout(TIMEOUT)
  return page
}

/** For a clean picture: no toasts, no caret. CSP-proof (a constructed sheet). */
async function cleanStyle(page) {
  await page.evaluate(() => {
    const s = new CSSStyleSheet()
    s.replaceSync(`.conv-toasts { display: none !important; } * { caret-color: transparent !important; }`)
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]
  })
}

async function join_(page, info) {
  await page.waitForSelector('#display-name')
  await page.fill('#display-name', info.viewer)
  // A Sam from an earlier run on a reused emulator (--keep) lingers on the
  // server until its QUIC session times out: "that name is in use" until then.
  const end = Date.now() + 90000
  for (;;) {
    await page.click('button[type=submit]')
    const r = await Promise.race([
      page.waitForSelector('.workspace', { timeout: 20000 }).then(() => 'in'),
      page.getByText('that name is in use').waitFor({ timeout: 20000 }).then(() => 'taken'),
    ])
    if (r === 'in') break
    if (Date.now() > end) throw new Error(`the name ${info.viewer} stays in use on the server`)
    log(`${info.viewer} is still connected from an earlier run; retrying`)
    await page.waitForTimeout(5000)
  }
  await page.waitForFunction(() => window.__mumbleNeo?.phase === 'connected')
  await cleanStyle(page)
}

async function drawer(page) {
  await page.click('[aria-label="Channels"]')
  await page.locator('button.channel', { hasText: 'Lobby' }).first().waitFor({ state: 'visible' })
  await page.waitForTimeout(500)
}

async function enterStage(page, info) {
  await drawer(page)
  await page.locator('button.channel', { hasText: info.channel }).first().click()
  await page.waitForFunction((ch) => document.querySelector('.phone-bar__title')?.textContent?.includes(ch), info.channel)
  // The drawer closes by itself on a channel; if not, Done.
  const done = page.locator('button:visible', { hasText: 'Done' })
  if (await done.count()) await done.first().click().catch(() => undefined)
}

function keyboardShown() {
  return /mInputShown=true/.test(sh('dumpsys input_method | grep mInputShown'))
}

async function settle(page) {
  await page.evaluate(() => document.activeElement?.blur?.())
  // Back would leave the page; with hw.keyboard=yes the IME should never show.
  if (keyboardShown()) throw new Error('the soft keyboard is open')
  await page.evaluate(() => document.fonts.ready)
  await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0))
  // Ana's ring lit, Sam's not (the mic is blocked for these two pictures).
  await page.waitForFunction((me) => {
    const label = (n) => document.querySelector(`.phone-tile[aria-label^="${n}"]`)?.getAttribute('aria-label') ?? ''
    return /: Speaking/.test(label('Ana')) && /: Not speaking/.test(label(`${me} (you)`))
  }, 'Sam')
  await page.waitForTimeout(800)
}

/**
 * The emulator's microphone is a steady synthetic tone (about -22 dBFS),
 * even with -no-audio, which opens Sam's voice activation. Android's
 * microphone privacy switch turns it into silence for the call and chat
 * pictures; it is switched on only after the page opened the microphone, so
 * Android shows no "unblock" dialog, and the privacy chip is off. Settings
 * gets the tone back: that is its live mic level.
 */
function micBlocked(on) {
  sh(`cmd sensor_privacy ${on ? 'enable' : 'disable'} 0 microphone`)
}

/** The demo-mode clock shows the device's own time, so it agrees with the chat's timestamps. */
function clock() {
  const hhmm = sh('date +%H%M').trim()
  sh(`am broadcast -a com.android.systemui.demo -e command clock -e hhmm ${hhmm}`)
}

function have(cmd) {
  return spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0
}

function compress(path) {
  if (have('pngquant')) {
    spawnSync('pngquant', ['--quality=85-100', '--speed=1', '--force', '--skip-if-larger', '--output', path, path], { stdio: 'ignore' })
  }
  if (have('oxipng')) spawnSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', path], { stdio: 'ignore' })
}

function shot(name) {
  clock()
  const path = join(OUT, `${name}.png`)
  writeFileSync(path, execFileSync(ADB, ['-s', serial, 'exec-out', 'screencap', '-p'], { env: ENV, maxBuffer: 64 << 20 }))
  compress(path)
  log(`${path} (${Math.round(statSync(path).size / 1024)} KiB)`)
}

// --- main -----------------------------------------------------------------------------

async function main() {
  mkdirSync(OUT, { recursive: true })
  for (const [what, p] of [['adb', ADB], ['the emulator', EMULATOR], ['avdmanager', AVDMANAGER]]) {
    if (!existsSync(p)) throw new Error(`${what} is missing at ${p} (ANDROID_HOME=${SDK})`)
  }
  buildApk()
  const sceneUrl = flag('scene-url', process.env.SHOTS_SCENE_URL ?? '')
  let info
  if (sceneUrl) {
    info = await attachScene(sceneUrl)
    log(`attached to the scene at ${info.url}`)
  } else {
    const port = Number(flag('port', process.env.SHOTS_PORT ?? 18473))
    log(`starting the scene on port ${port}`)
    info = await startScene(port)
  }
  await control(info, 'auto-chat/off')
  try {
    await bootEmulator()
    await prepareDevice()
    const page = await openApp(info)
    await join_(page, info)
    micBlocked(true)
    await enterStage(page, info)
    await settle(page)
    shot('call')

    await control(info, 'chat')
    await page.getByText(LAST_LINE).waitFor()
    await settle(page)
    shot('chat')

    // Settings > Voice (Profile, where it opens, shows the server address).
    await drawer(page)
    await page.click('[aria-label="Settings"]')
    await page.click('.v-select__button')
    await page.getByRole('option', { name: 'Voice', exact: true }).click()
    await page.getByText('Choose how your voice is sent').waitFor()
    micBlocked(false)
    // A live level: the peak line leaves -70 dBFS.
    await page.waitForFunction(() => /Peak −?[0-6]?\d dBFS/.test(document.body.innerText) && !/Peak −7\d dBFS/.test(document.body.innerText))
    await page.evaluate(() => document.activeElement?.blur?.())
    await page.waitForTimeout(1000)
    shot('settings')
  } finally {
    await control(info, 'auto-chat/on').catch(() => undefined)
  }
}

async function cleanup() {
  if (device) await device.close().catch(() => undefined)
  if (serial && !KEEP) {
    try {
      run(ADB, ['-s', serial, 'forward', '--remove-all'])
    } catch {
      // gone
    }
  }
  await stopEmulator()
  if (sceneProc && sceneProc.exitCode === null) {
    sceneProc.kill('SIGTERM')
    await new Promise((r) => {
      const t = setTimeout(r, 4000)
      sceneProc.on('exit', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) return
    stopping = true
    await cleanup()
    process.exit(130)
  })
}

main()
  .then(async () => {
    await cleanup()
    process.exit(0) // Playwright's adb connection may keep the loop alive
  })
  .catch(async (err) => {
    console.error(`android: ${err.stack ?? err}`)
    await cleanup()
    process.exit(1)
  })
