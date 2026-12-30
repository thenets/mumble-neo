/**
 * Browser regression for the Rust release binary with its real embedded web
 * client (no -web-dir): Chromium opens the page and the test checks that
 *
 *   - the page is the Mumble Neo client (title, build meta),
 *   - its script and style files load (200, the right content type, not empty),
 *   - /api/v1/info answers 200 with JSON,
 *   - nothing fails in the console (errors, page errors, failed requests,
 *     HTTP >= 400),
 *
 * and saves a screenshot. It starts its own server (temporary data dir,
 * free port) and its own browser, and closes both on success and on failure.
 *
 *   node scripts/rust-port/embedded-ui.test.mjs
 *   NEO_RUST_BIN=<path>   the binary (default core/target/release/mumble-neo)
 *   SHOTS=<dir>           where the screenshot goes (default: a temp dir, kept)
 *
 * Needs Playwright's Chromium (web/node_modules; `cd web && npx playwright
 * install chromium`).
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const bin = resolve(process.env.NEO_RUST_BIN ?? join(root, 'core/target/release/mumble-neo'))
const { chromium } = createRequire(join(root, 'web/package.json'))('playwright')

if (!existsSync(bin)) {
  console.error(`embedded-ui: ${bin} does not exist (cargo build --release in core/)`)
  process.exit(2)
}

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
  })
}

// The server's certificate is self-signed: ask /healthz without verifying it.
function healthy(port) {
  return new Promise((res) => {
    const req = httpsGet({ host: '127.0.0.1', port, path: '/healthz', rejectUnauthorized: false, timeout: 1000 }, (r) => {
      r.resume()
      res(r.statusCode === 200)
    })
    req.on('error', () => res(false))
    req.on('timeout', () => {
      req.destroy()
      res(false)
    })
  })
}

const work = mkdtempSync(join(tmpdir(), 'neo-embedded-ui-'))
const shots = process.env.SHOTS ?? join(work, 'shots')
mkdirSync(shots, { recursive: true })
const dataDir = join(work, 'data')
mkdirSync(dataDir)
const logFile = join(work, 'server.log')

let server = null
let browser = null
let exited = null
let serverLog = ''

async function stopServer() {
  if (!server || exited) return
  server.kill('SIGTERM')
  for (let i = 0; i < 100 && !exited; i++) await sleep(50)
  if (!exited) server.kill('SIGKILL')
}

async function main() {
  const port = await freePort()
  const base = `https://127.0.0.1:${port}`
  server = spawn(bin, ['-listen', `127.0.0.1:${port}`, '-data-dir', dataDir, '-mumble-classic=false'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', (d) => (serverLog += d))
  server.stderr.on('data', (d) => (serverLog += d))
  exited = null
  server.on('exit', (code, sig) => (exited = { code, sig }))

  let up = false
  for (let i = 0; i < 200 && !up && !exited; i++) {
    up = await healthy(port)
    if (!up) await sleep(50)
  }
  check('server answers /healthz', up, exited ? `exited ${JSON.stringify(exited)}` : '')
  if (!up) return

  browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: true })
  const page = await ctx.newPage()

  const problems = []
  const responses = []
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`)
  })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`))
  page.on('response', (r) => {
    responses.push({ url: r.url(), status: r.status(), type: r.headers()['content-type'] ?? '', req: r.request().resourceType() })
    if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`)
  })

  await page.goto(`${base}/`, { waitUntil: 'load' })
  await page.waitForLoadState('networkidle').catch(() => {})
  await sleep(500)

  const title = await page.title()
  check('page title is Mumble Neo', /mumble\s*neo/i.test(title), JSON.stringify(title))
  const build = await page.locator('meta[name="neo-ui-build"]').first().getAttribute('content').catch(() => null)
  check('page carries the neo-ui-build meta', !!build, String(build))
  const bodyText = (await page.locator('body').innerText()).trim()
  check('the client rendered something', bodyText.length > 0 || (await page.locator('body *').count()) > 1, `${bodyText.length} chars`)

  const own = responses.filter((r) => r.url.startsWith(base))
  const scripts = own.filter((r) => r.req === 'script')
  const styles = own.filter((r) => r.req === 'stylesheet')
  check('at least one script loaded', scripts.length > 0, `${scripts.length}`)
  check(
    'every script is 200 JavaScript',
    scripts.length > 0 && scripts.every((r) => r.status === 200 && /javascript/.test(r.type)),
    scripts.map((r) => `${r.status} ${r.type}`).join('; '),
  )
  check('at least one style loaded', styles.length > 0, `${styles.length}`)
  check(
    'every style is 200 CSS',
    styles.length > 0 && styles.every((r) => r.status === 200 && /text\/css/.test(r.type)),
    styles.map((r) => `${r.status} ${r.type}`).join('; '),
  )
  // The files the HTML names are the ones fetched (not just any request).
  const refs = await page.evaluate(() => [
    ...[...document.scripts].map((s) => s.src).filter(Boolean),
    ...[...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.href),
  ])
  check('the page names a script and a style', refs.length >= 2, `${refs.length} references`)
  for (const u of refs.filter((u) => u.startsWith(base))) {
    const r = await ctx.request.get(u)
    const len = (await r.body()).length
    check(`GET ${u.slice(base.length)} is non-empty`, r.ok() && len > 0, `${r.status()}, ${len} bytes`)
  }

  const infoResp = await ctx.request.get(`${base}/api/v1/info`)
  let info = null
  try {
    info = await infoResp.json()
  } catch {
    /* reported below */
  }
  check(
    '/api/v1/info is 200 JSON',
    infoResp.status() === 200 && /json/.test(infoResp.headers()['content-type'] ?? '') && info && typeof info === 'object',
    `${infoResp.status()} ${JSON.stringify(info)?.slice(0, 120)}`,
  )
  check(
    'the page itself fetched /api/v1/info',
    own.some((r) => r.url.endsWith('/api/v1/info') && r.status === 200),
    'the client asks for it at start',
  )

  await page.screenshot({ path: join(shots, 'embedded-ui.png'), fullPage: true })
  check('screenshot saved', existsSync(join(shots, 'embedded-ui.png')), join(shots, 'embedded-ui.png'))

  check('no console errors, warnings, failed or >=400 requests', problems.length === 0, problems.join(' | '))
  check('server still running', !exited, exited ? JSON.stringify(exited) : '')
}

try {
  await main()
} catch (e) {
  failures++
  console.log(`  FAIL  unexpected error — ${e?.stack ?? e}`)
} finally {
  if (browser) await browser.close().catch(() => {})
  await stopServer()
  if (failures) {
    console.log(`server log:\n${serverLog}`)
  }
  // Keep the screenshot where SHOTS says; remove the temporary data.
  if (!process.env.SHOTS) {
    console.log(`screenshot kept in ${shots}`)
    rmSync(dataDir, { recursive: true, force: true })
  } else {
    rmSync(work, { recursive: true, force: true })
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
  process.exit(failures ? 1 : 0)
}
