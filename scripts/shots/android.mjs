#!/usr/bin/env node
/**
 * Capture the native Android debug client using deterministic fake scenarios.
 *
 * Usage: node scripts/shots/android.mjs [--out DIR] [--keep] [--no-build] [--parity] [--serial emulator-N]
 *
 * The default run writes call.png, chat.png and settings.png for the
 * download page. --parity adds the Join and reconnect screens, a direct
 * message, a member sheet, expanded audio details, cameras and dark mode.
 * The emulator uses its own Pixel 7 AVD with the Android 36 Google APIs
 * arm64 image. Nothing connects to a server or opens a physical device.
 */
import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const KEEP = process.argv.includes('--keep')
const PARITY = process.argv.includes('--parity')
const NO_BUILD = process.argv.includes('--no-build')
const EXISTING = flag('serial', '')
const OUT = resolve(flag('out', join(ROOT, 'docs/shots/android')))
const AVD = 'mumble-neo-shots'
const IMAGE = 'system-images;android-36;google_apis;arm64-v8a'
const DEVICE = 'pixel_7'
const PKG = 'org.thenets.mumbleneo.debug'
const APK = join(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk')
const TIMEOUT = 30000
const ACTIVITY = `${PKG}/org.thenets.mumbleneo.MainActivity`

const SDK = process.env.ANDROID_HOME || join(homedir(), 'Library/Android/sdk')
const ENV = { ...process.env, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK }
if (!ENV.JAVA_HOME) ENV.JAVA_HOME = execFileSync('/usr/libexec/java_home', { encoding: 'utf8' }).trim()
const ADB = join(SDK, 'platform-tools/adb')
const EMULATOR = join(SDK, 'emulator/emulator')
const AVDMANAGER = join(SDK, 'cmdline-tools/latest/bin/avdmanager')
const AVD_HOME = process.env.ANDROID_AVD_HOME || join(homedir(), '.android/avd')

let emuProc = null
let serial = null

const log = (msg) => console.log(`android: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
}
const adb = (...args) => run(ADB, ['-s', serial, ...args])
const sh = (cmd) => adb('shell', ...cmd.split(' '))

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

// --- the emulator ---------------------------------------------------------------------

function devices() {
  return run(ADB, ['devices'])
    .split('\n')
    .slice(1)
    .map((line) => line.split('\t')[0])
    .filter((name) => /^emulator-\d+$/.test(name))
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
  if (EXISTING) {
    if (!/^emulator-\d+$/.test(EXISTING) || !devices().includes(EXISTING) || !avdName(EXISTING)) {
      throw new Error('--serial must identify a running Android emulator')
    }
    serial = EXISTING
    log(`using existing emulator ${serial}`)
    return
  }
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
  if (!serial || EXISTING) return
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

/** Demo-mode status bar, no animations, screen on. */
function prepareDevice() {
  const cmds = [
    'cmd uimode night no',
    'settings --user 0 put global window_animation_scale 0',
    'settings --user 0 put global transition_animation_scale 0',
    'settings --user 0 put global animator_duration_scale 0',
    'svc power stayon true',
    'input keyevent KEYCODE_WAKEUP',
    'wm dismiss-keyguard',
    'settings --user 0 put global sysui_demo_allowed 1',
    'settings --user 0 put secure show_ime_with_hard_keyboard 0',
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
    sh(`am broadcast --user 0 -a com.android.systemui.demo -e command ${cmd} ${Object.entries(extras).map(([k, v]) => `-e ${k} ${v}`).join(' ')}`)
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

function uiText() {
  sh('uiautomator dump /sdcard/shots-ui.xml')
  return sh('cat /sdcard/shots-ui.xml')
}

function installApp() {
  log('installing the debug APK')
  adb('install', '--user', '0', '-r', APK)
}

async function capture(name, scenario, expected, { screen = '', expanded = false, dark = false } = {}) {
  sh(`cmd uimode night ${dark ? 'yes' : 'no'}`)
  sh(`am force-stop --user 0 ${PKG}`)
  const args = [
    'am', 'start', '-W', '--user', '0', '-n', ACTIVITY, '--es', 'neo.fake', scenario,
    ...(screen ? ['--es', 'neo.screen', screen] : []),
    ...(expanded ? ['--ez', 'neo.expanded', 'true'] : []),
  ]
  const result = sh(args.join(' '))
  if (/Error:/i.test(result)) throw new Error(result)
  await until(`${name} to show ${expected}`, () => uiText().includes(expected))
  shot(name)
}

function clock() {
  sh('am broadcast --user 0 -a com.android.systemui.demo -e command clock -e hhmm 0941')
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
  if (!NO_BUILD) buildApk()
  if (!existsSync(APK)) throw new Error(`the debug APK is missing at ${APK}`)
  await bootEmulator()
  prepareDevice()
  installApp()
  await capture('call', 'quiet', 'Fake Neo')
  await capture('chat', 'quiet', 'Sure, sending them in a minute.', { screen: 'chat' })
  await capture('settings', 'quiet', 'Auto-enhance input', { screen: 'settings:voice' })
  if (!PARITY) return

  await capture('join', 'join', 'Join a Server')
  await capture('reconnect', 'reconnecting', 'Connection lost')
  await capture('member', 'quiet', 'Usually around in the evening.', { screen: 'member' })
  await capture('direct-message', 'quiet', 'Thanks for joining tonight.', { screen: 'dm' })
  await capture('audio-details', 'quiet', 'All voice settings', { expanded: true })
  await capture('cameras', 'cameras', 'Alice', { screen: 'cameras' })
  await capture('classic-dark', 'classic', 'Not end-to-end encrypted: someone here', { dark: true })
  writeFileSync(join(OUT, 'reference-revision.txt'), run('git', ['-C', ROOT, 'rev-parse', 'HEAD']))
}

let stopping = false
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) return
    stopping = true
    await stopEmulator()
    process.exit(130)
  })
}

main()
  .then(async () => {
    await stopEmulator()
    process.exit(0)
  })
  .catch(async (err) => {
    console.error(`android: ${err.stack ?? err}`)
    await stopEmulator()
    process.exit(1)
  })
