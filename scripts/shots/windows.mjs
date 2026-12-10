#!/usr/bin/env node
/**
 * Screenshots of the native Windows app (windows/, WinUI 3, MumbleNeo.exe;
 * the dist page's Windows tab) in the demo scene (scene.mjs,
 * docs/screenshots.md):
 *
 *   docs/shots/windows/call.png      the main window in Game night, Ana talking, no chat yet
 *   docs/shots/windows/chat.png      the same, after the conversation
 *   docs/shots/windows/settings.png  the Settings window, Voice
 *
 * Usage: node scripts/shots/windows.mjs [--port 18473] [--scene-url URL] [--out DIR]
 *          [--lane shots] [--app 'C:\path\MumbleNeo.exe'] [--no-build] [--dirty]
 *   (or scripts/shots/run.sh windows [-- args]). SHOTS_VERBOSE=1 shows the
 *   scene's, native.sh's and the app's lines.
 *
 * How it works, for a maintainer:
 *
 * - The app runs only in the UTM VM mumble-neo-win (docs/windows.md, "Test
 *   VM"), which must be up. The whole run holds windows/vm/lock.sh (the
 *   script re-executes itself under it, waiting up to SHOTS_WINDOWS_LOCK_WAIT
 *   s, default 3600), and never starts, stops or reconfigures the VM.
 * - Build: as `make windows-e2e` does: dotnet/scripts/native.sh win-arm64 on
 *   the host, windows/vm/sync.sh of HEAD into C:\neo\<lane> (default
 *   "shots"; SHOTS_WINDOWS_LANE), then a Debug `dotnet publish` there. A
 *   stamp in the VM (the git trees of windows/ and dotnet/ plus the DLLs'
 *   hashes) skips the sync and the publish when nothing changed. --dirty
 *   sends uncommitted files too; --no-build, or --app <an exe in the VM>,
 *   uses what is there.
 * - The scene runs on this Mac: its own on --port / SHOTS_PORT (another scene
 *   on another port does not matter), or a running one through --scene-url,
 *   as web.mjs. The VM reaches the Mac at its default gateway (UTM's shared
 *   network, 192.168.64.1); the app connects to the name
 *   demo.mumble-neo.test, which this script maps to that address in the
 *   guest's hosts file (left in place: it names nothing else). The app
 *   shows the address only in its tray tooltip and the Server menu, neither
 *   in a picture; the title bar shows the server's name.
 * - The app runs in test mode (docs/windows.md, "Test mode"), in neo's
 *   desktop session through windows/vm/run-interactive.ps1, driven over TCP
 *   (NEO_TEST_CONTROL, a port in 47600-47699, opened by the e2e suite's
 *   firewall rule neo-test-control, which this script creates if missing).
 *   NEO_TEST_JOIN joins as Sam straight into Game night, NEO_TEST_TOFU=accept
 *   answers the certificate prompt before the workspace is drawn,
 *   NEO_APPEARANCE=light forces the theme; Settings opens through the
 *   test-mode word `open-settings Voice`. No app code was needed. Test mode
 *   means: no updater (no banner), no saved state, and Neo.Audio's virtual
 *   audio device, so nothing reaches the VM's (muted) sound card at all and
 *   Sam has no microphone input (his ring stays dark, Ana's is lit).
 * - Pictures: scripts/shots/lib/windows-window.ps1, run in the desktop
 *   session, places the window (main: 1280x800 visible at the top left, over
 *   the taskbar, which is fine for PrintWindow; Settings: 880x780), clicks a
 *   bare spot of its title bar if it is not the active window (a key press
 *   would make WinUI draw focus rectangles), parks the pointer on an empty
 *   part of the taskbar, and takes PrintWindow(PW_RENDERFULLCONTENT) of the
 *   window: cropped to DWM's extended frame bounds (no invisible borders),
 *   at the VM's scale (100%, so 1:1 pixels), the 1 px frame (which
 *   PrintWindow leaves black) repainted as Windows 11's light grey one, the
 *   rounded corners transparent. PrintWindow draws neither the pointer nor
 *   anything covering the window, and renders Mica as its plain fallback
 *   colour, so the wallpaper does not matter.
 * - In-app toasts (someone joined, etc.) would be in the picture: the call
 *   picture waits 6 s after Ana is heard, and the chat lines are in the
 *   channel on screen (no toast). Check chat.png if the scene changes.
 * - pngquant and oxipng run if installed, as in web.mjs.
 */
import { spawn, execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const VMDIR = join(ROOT, 'windows/vm')
const HERE = dirname(fileURLToPath(import.meta.url))

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)

const OUT = resolve(flag('out', join(ROOT, 'docs/shots/windows')))
const LANE = flag('lane', process.env.SHOTS_WINDOWS_LANE ?? 'shots')
const RID = 'win-arm64'
const BASE = `C:\\neo\\${LANE}`
const APP = flag('app', `${BASE}\\windows\\publish\\${RID}\\MumbleNeo.exe`)
const RUNDIR = `${BASE}\\run\\shots`
const HOSTNAME = 'demo.mumble-neo.test'
const LAST_LINE = 'Ready when you are!'
/** The main window's visible frame (physical pixels; the VM's screen is 1280x800 at 100%). */
const MAIN_FRAME = [0, 0, 1280, 800]
const SETTINGS_FRAME = [200, 10, 880, 780]
/** Bare spots of each window's title bar, relative to its frame (a click there activates it). */
const MAIN_CLICK = [560, 20]
const SETTINGS_CLICK = [420, 15]
/** An empty bit of the taskbar (the widgets sit at its left end, Show desktop at its right). */
const PARK = [300, 790]

function log(msg) {
  console.log(`windows: ${msg}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// --- the VM --------------------------------------------------------------------------

function vmIp() {
  return execFileSync('bash', ['-c', `. "${join(VMDIR, 'lib.sh')}"; winvm_ip`]).toString().trim()
}

const SSH_OPTS = ['-i', process.env.NEO_WINVM_KEY || join(homedir(), '.ssh/neo_winvm_ed25519'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10']
const USER = process.env.NEO_WINVM_USER || 'neo'
const q = (s) => `'${String(s).replace(/'/g, "''")}'`

function execp(cmd, args, { timeout = 120000, inherit = false } = {}) {
  return new Promise((res, rej) => {
    if (inherit) {
      const c = spawn(cmd, args, { stdio: 'inherit' })
      const t = setTimeout(() => c.kill('SIGTERM'), timeout)
      c.on('exit', (code) => {
        clearTimeout(t)
        code === 0 ? res('') : rej(new Error(`${cmd.split('/').pop()} ${args[0] ?? ''} exited ${code}`))
      })
      return
    }
    execFile(cmd, args, { timeout, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      if (err) rej(new Error(`${cmd.split('/').pop()}: ${err.message.split('\n')[0]}: ${String(stderr).trim().slice(-600)}`))
      else res(String(stdout))
    })
  })
}

/** PowerShell in the VM (an SSH session: no desktop). */
const ps = (script, opts) => execp(join(VMDIR, 'ssh.sh'), [script], opts)

/** PowerShell in neo's desktop session, waiting for it (its stdout). */
function desktop(command, { timeout = 90 } = {}) {
  return execp(join(VMDIR, 'ssh.sh'), ['-f', join(VMDIR, 'run-interactive.ps1'), '-Command', command, '-TimeoutSec', String(timeout)], { timeout: (timeout + 60) * 1000 })
}

let ip = ''
const scpFrom = (remote, local) => execp('scp', ['-q', ...SSH_OPTS, `${USER}@${ip}:${remote.replace(/\\/g, '/')}`, local])
const scpTo = (local, remote) => execp('scp', ['-q', ...SSH_OPTS, local, `${USER}@${ip}:${remote.replace(/\\/g, '/')}`])

// --- the build -----------------------------------------------------------------------

function git(...args) {
  return execFileSync('git', ['-C', ROOT, ...args]).toString().trim()
}

async function build() {
  if (has('no-build') || has('app')) {
    const ok = await ps(`if (Test-Path ${q(APP)}) { 'yes' } else { 'no' }`)
    if (!ok.includes('yes')) throw new Error(`${APP} does not exist in the VM`)
    log(`using ${APP} as it is`)
    return
  }
  const t0 = Date.now()
  log('native DLLs (dotnet/scripts/native.sh win-arm64)')
  await execp(join(ROOT, 'dotnet/scripts/native.sh'), [RID], { timeout: 1200000, inherit: !!process.env.SHOTS_VERBOSE }).catch((e) => {
    throw new Error(`native.sh failed (SHOTS_VERBOSE=1 shows its output): ${e.message}`)
  })
  const h = createHash('sha256')
  h.update(git('rev-parse', 'HEAD:windows'))
  h.update(git('rev-parse', 'HEAD:dotnet'))
  const natives = join(ROOT, 'dotnet/native', RID)
  for (const f of readdirSync(natives).filter((f) => f.endsWith('.dll')).sort()) h.update(f).update(readFileSync(join(natives, f)))
  if (has('dirty')) h.update(execFileSync('git', ['-C', ROOT, 'diff', 'HEAD', '--', 'windows', 'dotnet'])).update(git('ls-files', '-o', '--exclude-standard', '--', 'windows', 'dotnet'))
  const stamp = h.digest('hex').slice(0, 32)
  const stampFile = `${BASE}\\.shots-build`
  const have = await ps(`if ((Test-Path ${q(APP)}) -and (Test-Path ${q(stampFile)})) { Get-Content ${q(stampFile)} }; exit 0`)
  if (have.trim() === stamp) {
    log(`the build in ${BASE} is current (${Math.round((Date.now() - t0) / 1000)} s)`)
    return
  }
  log(`sync to ${BASE} and dotnet publish (a cold build takes minutes)`)
  await execp(join(VMDIR, 'sync.sh'), [ROOT, LANE, ...(has('dirty') ? ['--dirty'] : [])], { timeout: 600000 })
  await ps(`cd ${q(`${BASE}\\windows`)}; $env:MSBUILDDISABLENODEREUSE=1; $env:DOTNET_CLI_USE_MSBUILD_SERVER=0; ` +
    `dotnet publish src\\Neo.App\\Neo.App.csproj -c Debug -r ${RID} -o publish\\${RID} -nodeReuse:false -p:UseSharedCompilation=false -clp:ErrorsOnly -v:q; ` +
    `if ($LASTEXITCODE -eq 0) { Set-Content -LiteralPath ${q(stampFile)} -Value '${stamp}' }; exit $LASTEXITCODE`, { timeout: 1800000 })
  log(`built in ${Math.round((Date.now() - t0) / 1000)} s`)
}

// --- the scene -----------------------------------------------------------------------

let sceneProc = null

function startScene(port) {
  return new Promise((res, rej) => {
    sceneProc = spawn(process.execPath, [join(HERE, 'scene.mjs'), '--port', String(port), '--no-auto-chat'], { stdio: ['pipe', 'pipe', 'inherit'] })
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

async function stopScene() {
  if (!sceneProc || sceneProc.exitCode !== null) return
  sceneProc.removeAllListeners('exit')
  sceneProc.kill('SIGTERM')
  await new Promise((r) => {
    const t = setTimeout(r, 5000)
    sceneProc.on('exit', () => {
      clearTimeout(t)
      r()
    })
  })
}

// --- the app -------------------------------------------------------------------------

/** One app instance in the VM's desktop, its test-mode lines over TCP. */
class App {
  static port = 47600 + Math.floor(Math.random() * 100)

  constructor(label, env) {
    this.label = label
    this.env = env
    this.port = 47600 + ((App.port++ - 47600) % 100)
    this.lines = []
    this.waiters = []
  }

  async start() {
    const vars = { ...this.env, NEO_TEST_CONTROL: `tcp:0.0.0.0:${this.port}` }
    const sets = Object.entries(vars).map(([k, v]) => `$env:${k}=${q(v)}`).join('; ')
    const outDir = `${RUNDIR}\\${this.label}`
    await execp(join(VMDIR, 'ssh.sh'), ['-f', join(VMDIR, 'run-interactive.ps1'), '-Command', `${sets}; & cmd.exe /c '"${APP}"'`, '-NoWait', '-OutDir', outDir], { timeout: 90000 })
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const s = await new Promise((r) => {
        const c = net.connect(this.port, ip)
        const t = setTimeout(() => (c.destroy(), r(null)), 4000)
        c.once('connect', () => (clearTimeout(t), r(c)))
        c.once('error', () => (clearTimeout(t), r(null)))
      })
      if (s) {
        this.socket = s
        break
      }
      await sleep(500)
    }
    if (!this.socket) throw new Error(`the app (${this.label}) never answered on ${ip}:${this.port}`)
    // The app quits when its last control client goes: keep this one open until quit.
    this.socket.setKeepAlive(true, 1000)
    let buf = ''
    this.socket.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        this.lines.push(line)
        if (process.env.SHOTS_VERBOSE) console.log(`    [${this.label}] ${line.slice(0, 160)}`)
        for (const w of [...this.waiters]) if (w.test(line)) w.done(line)
      }
    })
    this.socket.on('error', () => undefined)
    this.socket.on('close', () => {
      this.closed = true
      for (const w of [...this.waiters]) w.done(null)
    })
  }

  /** neotest <word> k=v → { word, k: v } */
  static parse(line) {
    const parts = line.split(' ')
    const o = { word: parts[1] }
    for (const p of parts.slice(2)) {
      const i = p.indexOf('=')
      if (i > 0) o[p.slice(0, i)] = p.slice(i + 1)
    }
    return o
  }

  /** Resolves with the first line (already said, or to come) where word and pred match; throws on timeout. */
  waitFor(word, pred = () => true, timeout = 60000, from = 0) {
    const test = (line) => {
      if (!line.startsWith(`neotest ${word} `) && line !== `neotest ${word}`) return false
      return pred(App.parse(line))
    }
    const seen = this.lines.slice(from).find(test)
    if (seen) return Promise.resolve(App.parse(seen))
    return new Promise((res, rej) => {
      const w = {
        test,
        done: (line) => {
          clearTimeout(t)
          this.waiters = this.waiters.filter((x) => x !== w)
          line ? res(App.parse(line)) : rej(new Error(`the app (${this.label}) closed while waiting for "${word}"`))
        },
      }
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w)
        rej(new Error(`the app (${this.label}) did not say "${word}" within ${timeout / 1000} s; its last lines:\n  ${this.lines.slice(-12).join('\n  ')}`))
      }, timeout)
      this.waiters.push(w)
    })
  }

  send(line) {
    this.socket.write(`${line}\n`)
  }

  async quit() {
    if (!this.socket || this.closed) return
    this.send('quit')
    await Promise.race([new Promise((r) => this.socket.once('close', r)), sleep(10000)])
    this.socket.destroy()
  }
}

/** Joins as Sam into Game night and waits until the picture would be complete. */
async function launch(info, label, env = {}) {
  const app = new App(label, {
    NEO_TEST_JOIN: `${HOSTNAME}:${info.port}/${info.channel}`,
    NEO_TEST_NAME: info.viewer,
    NEO_TEST_TOFU: 'accept',
    NEO_APPEARANCE: 'light',
    ...env,
  })
  await app.start()
  const started = await app.waitFor('started', () => true, 60000)
  app.pid = Number(started.pid)
  await app.waitFor('channel', (e) => e.name === info.channel.replace(/ /g, '_'), 60000)
  await app.waitFor('talking', (e) => e.name === 'Ana' && e.on === '1', 30000)
  return app
}

/** Places a window of the app (by title), then a PNG of it into OUT. */
async function shoot(app, title, frame, click, name) {
  const remote = `${RUNDIR}\\${name}.png`
  const out = await desktop(`& 'C:\\neo\\tmp\\windows-window.ps1' -ProcessId ${app.pid} -Title ${q(title)} -Place '${frame.join(',')}' -Click '${click.join(',')}' -Park '${PARK.join(',')}' -Out ${q(remote)}`)
  if (!/saved w=/.test(out)) throw new Error(`no picture of "${title}": ${out}`)
  if (/active=0/.test(out)) log(`warning: the ${title} window was not active (its title bar is drawn inactive)`)
  const path = join(OUT, `${name}.png`)
  await scpFrom(remote, path)
  compress(path)
  log(`${path} (${out.match(/saved w=(\d+) h=(\d+)/).slice(1).join('x')}, ${Math.round(statSync(path).size / 1024)} KiB)`)
}

function haveCmd(cmd) {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function compress(path) {
  if (haveCmd('pngquant')) {
    try {
      execFileSync('pngquant', ['--quality=85-100', '--speed=1', '--force', '--skip-if-larger', '--output', path, path], { stdio: 'ignore' })
    } catch {
      // quality floor not met, or larger: keep the original
    }
  }
  if (haveCmd('oxipng')) execFileSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', path], { stdio: 'ignore' })
}

// --- main ----------------------------------------------------------------------------

async function run() {
  mkdirSync(OUT, { recursive: true })
  const apps = []
  let info = null
  const t0 = Date.now()
  try {
    ip = vmIp()
    await ps('exit 0', { timeout: 30000 }).catch((e) => {
      throw new Error(`the Windows VM does not answer (is mumble-neo-win running?): ${e.message}`)
    })
    await build()

    const sceneUrl = flag('scene-url', process.env.SHOTS_SCENE_URL ?? '')
    if (sceneUrl) {
      info = await attachScene(sceneUrl)
      log(`attached to the scene at ${info.url}`)
    } else {
      const port = Number(flag('port', process.env.SHOTS_PORT ?? 18473))
      log(`starting the scene on port ${port}`)
      info = await startScene(port)
    }
    await control(info, 'auto-chat/off')

    // The guest: the demo name, the control ports, the capture helper and no leftovers.
    const appq = q(APP)
    await ps(`$gw = (Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Sort-Object RouteMetric | Select-Object -First 1).NextHop
$h = "$env:SystemRoot\\System32\\drivers\\etc\\hosts"
$want = "$gw ${HOSTNAME}"
$lines = @(Get-Content $h | Where-Object { $_ -notmatch '\\s${HOSTNAME.replace(/\./g, '\\.')}(\\s|$)' })
if (-not ((Get-Content $h) -contains $want)) { Set-Content -Encoding ASCII $h ($lines + $want); ipconfig /flushdns | Out-Null }
if (-not (Get-NetFirewallRule -Name neo-test-control -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name neo-test-control -DisplayName 'Mumble Neo test control (e2e)' -Direction Inbound -Protocol TCP -LocalPort 47600-47699 -Action Allow -Profile Any | Out-Null }
Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${appq} } | Stop-Process -Force -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${q(RUNDIR)}
New-Item -Force -ItemType Directory ${q(RUNDIR)}, 'C:\\neo\\tmp' | Out-Null
exit 0`)
    await scpTo(join(HERE, 'lib/windows-window.ps1'), 'C:\\neo\\tmp\\windows-window.ps1')

    // Sam joins with no microphone input at all (test mode's virtual device): only Ana's ring is lit.
    const sam = await launch(info, 'sam')
    apps.push(sam)
    sam.send('window show')
    // Avatars decoded, the joins' toasts gone, the speaking ring steady.
    await sleep(6000)
    await shoot(sam, 'Mumble Neo', MAIN_FRAME, MAIN_CLICK, 'call')
    const mark = sam.lines.length
    await control(info, 'chat')
    await sam.waitFor('chat', (e) => e.text === LAST_LINE.replace(/ /g, '_'), 30000, mark)
    await sleep(2500)
    await shoot(sam, 'Mumble Neo', MAIN_FRAME, MAIN_CLICK, 'chat')

    sam.send('open-settings Voice')
    await sam.waitFor('settings', (e) => e.pane === 'Voice', 20000)
    await sleep(2500)
    await shoot(sam, 'Mumble Neo Settings', SETTINGS_FRAME, SETTINGS_CLICK, 'settings')
    sam.send('close-settings')
    await sam.quit()
    apps.pop()
    log(`done in ${Math.round((Date.now() - t0) / 1000)} s`)
  } finally {
    for (const a of apps) await a.quit().catch(() => undefined)
    if (ip) {
      await ps(`Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${q(APP)} } | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0`).catch(() => undefined)
    }
    if (info) await control(info, 'auto-chat/on').catch(() => undefined)
    await stopScene()
  }
}

process.on('unhandledRejection', (e) => {
  console.error(`windows: ${e?.stack ?? e}`)
  process.exit(1)
})

// --- the lock ------------------------------------------------------------------------

if (process.env.SHOTS_WINDOWS_LOCKED !== '1') {
  // Everything below runs holding the VM's lock (docs/windows.md, "Using it").
  const wait = process.env.SHOTS_WINDOWS_LOCK_WAIT ?? '3600'
  const child = spawn(join(VMDIR, 'lock.sh'), ['-w', wait, '--', process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, SHOTS_WINDOWS_LOCKED: '1' },
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
} else {
  await run()
}
