#!/usr/bin/env node
/**
 * Screenshots of the web client (the dist page's Docker tab: the client the
 * server serves) in the demo scene (scene.mjs, docs/screenshots.md):
 *
 *   docs/shots/docker/call.png      Game night, Ana talking, no chat yet
 *   docs/shots/docker/chat.png      the same, after the conversation
 *   docs/shots/docker/settings.png  Settings > Voice, Sam's mic level live
 *
 * Headless Chromium from web/node_modules, light theme, 1280x800 at device
 * scale 2, fake microphone from a WAV written here, all audio output muted
 * (--mute-audio): nothing is heard on this machine.
 *
 * Usage: node scripts/shots/web.mjs [--scene-url URL] [--port 18473] [--out DIR]
 *
 * Without --scene-url it starts its own scene on --port (SHOTS_PORT) and
 * stops it afterwards. --scene-url attaches to a running one: its control
 * URL (http://127.0.0.1:<port+1>/) or its page URL (https://…:<port>/).
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { chromium } = await import(join(ROOT, 'web/node_modules/playwright/index.mjs')).catch(() => {
  console.error('web: Playwright is not installed; run: cd web && npm ci')
  process.exit(2)
})

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const OUT = resolve(flag('out', join(ROOT, 'docs/shots/docker')))
const VIEWPORT = { width: 1280, height: 800 }
const TIMEOUT = 30000
const LAST_LINE = 'Ready when you are!'

const tmp = mkdtempSync(join(tmpdir(), 'mumble-neo-shots-web-'))
let sceneProc = null

function log(msg) {
  console.log(`web: ${msg}`)
}

async function cleanup() {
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
  rmSync(tmp, { recursive: true, force: true })
}

// --- the scene ------------------------------------------------------------------------

/** Starts scene.mjs and resolves with its ready info. */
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
  const control = u.protocol === 'https:' ? `http://127.0.0.1:${Number(u.port) + 1}/` : u.href
  const r = await fetch(new URL('info', control))
  if (!r.ok) throw new Error(`${control}info answered ${r.status}`)
  return r.json()
}

async function control(info, path) {
  const r = await fetch(new URL(path, info.control), { signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  await r.text()
}

// --- audio fixtures -------------------------------------------------------------------

/** A 16-bit mono 48 kHz WAV of `samples` (floats in -1..1). */
function wav(path, samples) {
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), i * 2))
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + data.length, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(48000, 24)
  h.writeUInt32LE(96000, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(data.length, 40)
  writeFileSync(path, Buffer.concat([h, data]))
  return path
}

/** Ten seconds of a vowel-like babble around -18 dBFS (Chromium loops the file). */
function babble() {
  const out = new Float32Array(48000 * 10)
  let phase = 0
  for (let i = 0; i < out.length; i++) {
    const t = i / 48000
    const syl = (t * 4.3) % 1
    const env = 0.35 + 0.65 * Math.sin(Math.PI * syl)
    const f0 = 150 + 30 * Math.sin(2 * Math.PI * 0.7 * t)
    phase += f0 / 48000
    let s = 0
    for (let k = 1; k <= 12; k++) s += Math.sin(2 * Math.PI * k * phase) / k
    out[i] = s * env * 0.12
  }
  return out
}

// --- the browser ----------------------------------------------------------------------

/** CSS for a clean picture: no toasts, no caret, no transitions mid-shot. */
const CLEAN_CSS = `
  .conv-toasts { display: none !important; }
  * { caret-color: transparent !important; }
`

async function openSam(info, micWav) {
  const browser = await chromium.launch({
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${micWav}`,
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      '--hide-scrollbars',
    ],
  })
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    colorScheme: 'light',
    reducedMotion: 'reduce',
    ignoreHTTPSErrors: true,
    // Only so the style tag below may go in; the page is otherwise as served.
    bypassCSP: true,
    permissions: ['microphone'],
    locale: 'en-US',
    timezoneId: 'UTC',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(TIMEOUT)
  await page.goto(info.url, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name')
  await page.fill('#display-name', info.viewer)
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace')
  await page.waitForFunction(() => window.__mumbleNeo?.phase === 'connected')
  await page.addStyleTag({ content: CLEAN_CSS })
  const close = async () => {
    // The page first, so the session's close gets out (harness.mjs).
    await page.close().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 500))
    await browser.close()
  }
  return { page, close }
}

async function enterStage(page, info) {
  await page.locator('[data-channel-id] > .channel-row button.channel', { hasText: info.channel }).first().click()
  await page.waitForFunction((ch) => document.querySelector('[aria-current=location] .channel-name')?.textContent?.trim() === ch, info.channel)
}

/** Everything settled: fonts, avatar images, Ana's speaking ring, no hover. */
async function settle(page) {
  // Park the pointer on empty space so nothing shows a hover state.
  await page.mouse.move(VIEWPORT.width - 120, VIEWPORT.height - 160)
  await page.evaluate(() => document.activeElement?.blur?.())
  await page.evaluate(() => document.fonts.ready)
  await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0))
  // Five members listed, and somebody other than us speaking.
  await page.waitForFunction(() => document.querySelectorAll('.avatar.is-speaking').length >= 2)
  await page.waitForTimeout(600)
}

async function shot(page, name) {
  const path = join(OUT, `${name}.png`)
  await page.screenshot({ path, animations: 'disabled', caret: 'hide' })
  compress(path)
  log(`${path} (${Math.round(statSync(path).size / 1024)} KiB)`)
}

function have(cmd) {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Lossless oxipng, and pngquant's palette when it stays sharp; only if installed. */
function compress(path) {
  if (have('pngquant')) {
    try {
      execFileSync('pngquant', ['--quality=85-100', '--speed=1', '--force', '--skip-if-larger', '--output', path, path], { stdio: 'ignore' })
    } catch {
      // quality floor not met, or larger: keep the original
    }
  }
  if (have('oxipng')) execFileSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', path], { stdio: 'ignore' })
}

// --- main -----------------------------------------------------------------------------

async function main() {
  mkdirSync(OUT, { recursive: true })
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
  // The call picture is the channel before anyone wrote in it.
  await control(info, 'auto-chat/off')
  try {
    const silent = wav(join(tmp, 'silence.wav'), new Float32Array(48000))
    const sam = await openSam(info, silent)
    try {
      await enterStage(sam.page, info)
      await settle(sam.page)
      await shot(sam.page, 'call')
      await control(info, 'chat')
      await sam.page.getByText(LAST_LINE).waitFor()
      await settle(sam.page)
      await shot(sam.page, 'chat')
    } finally {
      await sam.close()
    }

    // Settings > Voice with a live mic level: Sam talks this time.
    const voiced = await openSam(info, wav(join(tmp, 'babble.wav'), babble()))
    try {
      await enterStage(voiced.page, info)
      await voiced.page.click('[aria-label="Settings"]')
      await voiced.page.getByRole('navigation').getByText('Voice', { exact: true }).first().click()
      await voiced.page.getByText('Choose how your voice is sent').waitFor()
      await voiced.page.mouse.move(VIEWPORT.width - 120, VIEWPORT.height - 160)
      await voiced.page.evaluate(() => document.fonts.ready)
      // The meter shows a live level (the peak line leaves -70 dBFS).
      await voiced.page.waitForFunction(() => /Peak −?[0-6]?\d dBFS/.test(document.body.innerText) && !/Peak −7\d dBFS/.test(document.body.innerText))
      await voiced.page.waitForTimeout(800)
      await shot(voiced.page, 'settings')
    } finally {
      await voiced.close()
    }
  } finally {
    await control(info, 'auto-chat/on').catch(() => undefined)
  }
}

main()
  .then(() => cleanup())
  .catch(async (err) => {
    console.error(`web: ${err.stack ?? err}`)
    await cleanup()
    process.exit(1)
  })
