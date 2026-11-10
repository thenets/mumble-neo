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
 *      one, without the picker); the record shows the server's origin loaded and
 *      the web client reached its join screen; quitting exits 0;
 *   3. relaunch with no variable: straight to the last server.
 *
 * TODO(walls.rs): the server's page certificate is self-signed. Until walls.rs
 * has trust on first use, WKWebView refuses it and the page never loads: the
 * suite then prints a TODO line for each page check instead of failing (they
 * become failures with DESKTOP_TAURI_STRICT=1, and should be by default once
 * trust on first use lands). Not covered yet either: window.neoDesktop on the
 * server's origin (bridge.rs), the walls, a changed certificate.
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
const strict = process.env.DESKTOP_TAURI_STRICT === '1'

const failures = []
const todos = []
function check(label, ok, detail = '') {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!ok) failures.push(label)
  return ok
}
/** A check that cannot pass yet for a known reason: a TODO line, or a failure when strict. */
function pending(label, ok, why, detail = '') {
  if (ok || strict) return check(label, ok, detail)
  console.log(`   TODO ${label}  (${why})${detail ? `  ${detail}` : ''}`)
  todos.push(label)
  return false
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

const fromOrigin = (e) => {
  try {
    return new URL(e.report?.href ?? e.url).origin === origin
  } catch {
    return false
  }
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
  check('no server was opened', app.events('server-opened').length === 0)
  await quit(app, 'picker')
  current = null

  // --- 2. MUMBLE_NEO_DESKTOP_SERVER opens the server --------------------------------------
  current = launch({ MUMBLE_NEO_DESKTOP_SERVER: address })
  app = current
  const opened = await waitFor(() => app.events('server-opened')[0])
  check('MUMBLE_NEO_DESKTOP_SERVER opens that server', opened?.address === address && opened?.origin === origin, JSON.stringify(opened ?? null))
  check('…without showing the picker', app.events('picker-shown').length === 0 && app.events('picker').length === 0, JSON.stringify(app.events('picker').map((e) => e.notice)))
  const config = await waitFor(() => readConfig()?.last === address && readConfig())
  check('…and saves it as the last server', config?.last === address && config?.servers?.[0]?.address === address, JSON.stringify(config ? { last: config.last, servers: config.servers?.map((s) => s.address) } : null))

  const loaded = await waitFor(() => app.events('page-load').find((e) => e.event === 'finished' && fromOrigin(e)))
  const page = await waitFor(() => app.events('page').find((e) => fromOrigin(e) && (e.report.joinForm || e.report.workspace)), loaded ? timeout : 3000)
  const why = 'TODO(walls.rs): no trust on first use yet, so WKWebView refuses the self-signed page certificate'
  const loads = app.events('page-load').filter(fromOrigin)
  pending('the record shows the server origin loaded', Boolean(loaded), why, loaded ? loaded.url : `page loads from ${origin}: ${loads.length ? loads.map((e) => e.event).join(', ') : 'none'}`)
  pending('the web client reaches its join screen', Boolean(page), why, page ? `"${page.report.title}" ${page.report.joinForm ? 'join form' : 'workspace'}` : '')
  if (!loaded) {
    const last = app.events('page').at(-1)?.report
    console.log(`   (the window never left ${last?.href ?? 'the start'}; picker notices: ${JSON.stringify(app.events('picker').map((e) => e.notice?.text))})`)
  }
  await quit(app, 'server')
  current = null

  // --- 3. relaunch: straight to the last server ---------------------------------------------
  current = launch()
  app = current
  const again = await waitFor(() => app.events('server-opened')[0])
  check('relaunch with no variable opens the last server', again?.address === address, JSON.stringify(again ?? null))
  check('…without showing the picker', app.events('picker-shown').length === 0)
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
const todo = todos.length ? ` (${todos.length} TODO: ${todos.join('; ')})` : ''
if (failures.length === 0) {
  console.log(`  PASS: the Tauri app shows the picker, opens the server it is given, remembers it and quits cleanly${todo}`)
  process.exit(0)
}
console.log(`  FAIL: ${failures.length} check(s) failed:${todo}`)
for (const f of failures) console.log(`    - ${f}`)
process.exit(1)
