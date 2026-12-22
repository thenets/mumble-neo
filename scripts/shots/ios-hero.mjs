#!/usr/bin/env node
/**
 * The README's animation: the iPhone app in the demo scene (scene.mjs,
 * docs/screenshots.md), recorded in the simulator.
 *
 *   docs/shots/ios/hero.webp        the channel tree while messages arrive,
 *                                   then the chat, in a phone frame, looping
 *   docs/shots/ios/hero-still.png   its first frame, for reduced motion
 *
 * Dark appearance. The microphone is a synthetic tone (NEO_TEST_TONE_HZ: the
 * real one is never opened, so there is no permission prompt) and the output
 * is silent (NEO_TEST_SILENT): nothing is heard on this machine.
 *
 * Usage: node scripts/shots/ios-hero.mjs [--app PATH] [--scene-url URL] [--port 18473] [--out DIR]
 *
 * Needs `make server ios` first, ffmpeg, and Python 3 with Pillow. It
 * restarts the simulator named $IOS_SIM (mumble-neo-ios), which must be shut
 * down when it starts, and shuts it down again.
 */
import { spawn, execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { attachScene, compress, control, execp, flag, sleep, startScene, stopScene } from './lib/common.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const OUT = resolve(flag('out', join(ROOT, 'docs/shots/ios')))
const APP = resolve(flag('app', join(ROOT, 'ios/build/DerivedData/Build/Products/Debug-iphonesimulator/MumbleNeo.app')))
const BUNDLE = 'org.thenets.mumbleneo.ios'

const log = (msg) => console.log(`ios-hero: ${msg}`)
const simctl = (...args) => execp('xcrun', ['simctl', ...args])

const tmp = mkdtempSync(join(tmpdir(), 'mumble-neo-shots-ios-'))
let udid = null
let booted = false
let running = null // { path, fd, exited }: the app, and the FIFO its commands go through

/** Launches the app as Sam in Game night; its commands come from a FIFO, and it quits when that closes. */
async function launch(name, info, env = {}) {
  const container = (await simctl('get_app_container', udid, BUNDLE, 'data')).trim()
  const path = join(container, 'tmp', `neo-hero-${process.pid}-${name}.fifo`)
  mkdirSync(dirname(path), { recursive: true })
  execFileSync('mkfifo', [path])
  const fd = openSync(path, constants.O_RDWR)
  const all = {
    NEO_APPEARANCE: 'dark',
    NEO_TEST_JOIN: `127.0.0.1:${info.port}/${info.channel}`,
    NEO_TEST_NAME: info.viewer,
    NEO_TEST_TOFU: 'accept',
    NEO_TEST_TONE_HZ: '220',
    NEO_TEST_SILENT: '1',
    NEO_TEST_CAMERA: 'off',
    NEO_TEST_STDIN: path,
    ...env,
  }
  const child = Object.fromEntries(Object.entries(all).map(([k, v]) => [`SIMCTL_CHILD_${k}`, v]))
  const app = spawn('xcrun', ['simctl', 'launch', '--console', '--terminate-running-process', udid, BUNDLE], { env: { ...process.env, ...child }, stdio: ['ignore', 'pipe', 'ignore'] })
  running = { path, fd, exited: new Promise((r) => app.on('exit', r)) }
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('the app did not join the scene within 30 s')), 30000)
    app.on('exit', () => rej(new Error('the app quit before it joined')))
    createInterface({ input: app.stdout }).on('line', (line) => {
      if (process.env.SHOTS_VERBOSE) console.log(`  ${line}`)
      if (/^neotest status phase=connected\b/.test(line)) {
        clearTimeout(t)
        res()
      }
    })
  })
  await sleep(4000) // avatars loaded, launch animations over
}

/** Quits the app cleanly: killed, it would leave its name taken on the server for the next launch. */
async function quit() {
  if (!running) return
  const { path, fd, exited } = running
  running = null
  writeSync(fd, 'quit\n')
  await Promise.race([exited, sleep(5000)])
  closeSync(fd)
  rmSync(path, { force: true })
}

/** Records the screen while the scene's conversation is posted. */
async function record(name, info) {
  const path = join(tmp, `${name}.mov`)
  const rec = spawn('xcrun', ['simctl', 'io', udid, 'recordVideo', '--codec', 'h264', '--force', path], { stdio: 'ignore' })
  const done = new Promise((r) => rec.on('exit', r))
  await sleep(1500)
  await control(info, 'chat')
  await sleep(3000)
  rec.kill('SIGINT')
  await done
  return path
}

async function main() {
  if (!existsSync(APP)) throw new Error(`no app at ${APP}; run: make ios`)
  udid = (await execp(join(ROOT, 'ios/scripts/sim.sh'), [])).trim()
  const state = Object.values(JSON.parse(await simctl('list', 'devices', '--json')).devices).flat().find((d) => d.udid === udid)?.state
  if (state !== 'Shutdown') throw new Error(`the simulator is ${state}: something else may be using it; shut it down, or set IOS_SIM`)

  const url = flag('scene-url', '')
  const info = url ? await attachScene(url) : await startScene(Number(flag('port', process.env.SHOTS_PORT ?? '18473')))
  await control(info, 'auto-chat/off')
  log(`booting ${udid}`)
  booted = true
  await simctl('bootstatus', udid, '-b')
  await simctl('install', udid, APP)
  await simctl('status_bar', udid, 'override', '--time', '9:41', '--batteryState', 'discharging', '--batteryLevel', '100', '--cellularBars', '4', '--wifiBars', '3')

  await launch('home', info)
  const home = await record('home', info)
  await quit()
  await launch('chat', info, { NEO_SCREEN: 'chat' })
  const chat = await record('chat', info)
  await quit()
  if (url) await control(info, 'auto-chat/on')

  log('framing')
  mkdirSync(OUT, { recursive: true })
  await execp('python3', [join(HERE, 'lib/phone-frame.py'), OUT, home, chat], { inherit: true })
  compress(join(OUT, 'hero-still.png'))
  for (const f of ['hero.webp', 'hero-still.png']) log(`${join(OUT, f)} ${Math.round(statSync(join(OUT, f)).size / 1024)} KB`)
}

async function cleanup() {
  await quit()
  if (booted) {
    await simctl('status_bar', udid, 'clear').catch(() => {})
    await simctl('shutdown', udid).catch(() => {})
  }
  await stopScene()
  rmSync(tmp, { recursive: true, force: true })
}

let code = 0
try {
  await main()
} catch (err) {
  console.error(`ios-hero: ${err.message}`)
  code = 1
}
await cleanup()
process.exit(code)
