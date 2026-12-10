#!/usr/bin/env node
/**
 * Screenshots of the native Linux app (linux/, GTK 4 + libadwaita on .NET,
 * MumbleNeo; the dist page's Linux tab) in the demo scene (scene.mjs,
 * docs/screenshots.md):
 *
 *   docs/shots/linux/call.png      the main window in Game night, Ana talking, no chat yet
 *   docs/shots/linux/chat.png      the same, after the conversation
 *   docs/shots/linux/settings.png  the Preferences dialog, Voice
 *
 * Usage: node scripts/shots/linux.mjs [--port 18473] [--scene-url URL] [--out DIR]
 *          [--lane shots] [--no-build] [--dirty] [--debug]
 *   (or scripts/shots/run.sh linux [-- args]). SHOTS_VERBOSE=1 shows the
 *   scene's, the build's and the app's lines; --debug also keeps a full-screen
 *   capture of the VM's desktop next to each picture (<name>-screen.png).
 *
 * How it works, for a maintainer:
 *
 * - The app runs only in the Tart VM mumble-neo-linux (docs/linux.md, "Test
 *   VM"). The whole run holds linux/vm/lock.sh (the script re-executes itself
 *   under it, waiting up to SHOTS_LINUX_LOCK_WAIT s, default 3600). A VM that
 *   is stopped is started (linux/vm/start.sh: headless, --no-audio, so the
 *   guest has no sound device at all) and stopped again at the end
 *   (linux/vm/stop.sh); one that was running is left running. Only one VM
 *   fits on the 24 GB host: stop the Windows (UTM) and macOS (Tart) VMs
 *   first, or the start fails or swaps.
 * - Build: as `make linux-e2e` does: dotnet/scripts/native.sh linux-arm64 on
 *   the host, linux/vm/sync.sh of HEAD into ~/neo/<lane> (default "shots";
 *   SHOTS_LINUX_LANE), then linux/native/build.sh and a Debug `dotnet build`
 *   of Neo.Linux.App there. A stamp in the VM (the git trees of linux/ and
 *   dotnet/ plus the native libraries' hashes) skips the sync and the build
 *   when nothing changed. libneo.so carries the commit id, so a new commit
 *   always means one (incremental, ~15 s) rebuild; a second run on the same
 *   commit skips it. --dirty sends uncommitted files too; --no-build uses
 *   what is there.
 * - The scene runs on this Mac: its own on --port / SHOTS_PORT (another scene
 *   on another port does not matter), or a running one through --scene-url,
 *   as web.mjs. The VM reaches the Mac at its default gateway (Tart's NAT,
 *   192.168.64.1); the app connects to the name demo.mumble-neo.test, which
 *   this script maps to that address in the guest's /etc/hosts (left in
 *   place: it names nothing else). No picture shows the address: the header
 *   bar shows the server's name.
 * - The app runs in test mode (docs/linux.md, "Test mode and the VM suite")
 *   in neo's GNOME session, as a transient user unit (linux/vm/run-session.sh),
 *   driven over TCP (NEO_TEST_CONTROL, a port in 47700-47799, opened in
 *   firewalld's runtime config as the e2e suite does). NEO_TEST_JOIN joins as
 *   Sam straight into Game night, NEO_TEST_TOFU=accept answers the
 *   certificate prompt before the workspace is drawn, NEO_APPEARANCE=light
 *   forces the light style, NEO_SIZE the window's size; Preferences opens
 *   through the test-mode word `open-settings Voice`. No app code was
 *   needed. Test mode means: no updater (no banner), no saved state, and
 *   Neo.Audio's virtual audio device, so nothing reaches PulseAudio at all
 *   (and the VM has no sound card anyway) and Sam has no microphone input
 *   (his ring stays dark, Ana's is lit).
 * - Pictures: the app's own `shot <path>` (WindowShot.cs): the window's widget
 *   tree rendered by its own GSK renderer, no compositor. So: the window
 *   only, its libadwaita header bar and rounded corners (transparent), no
 *   shadow, no pointer, no GNOME top bar, whatever the overview or
 *   notifications are doing. Preferences is an AdwDialog, drawn inside the
 *   main window, so settings.png is the main window with the dialog over it.
 *   The scale is the VM's (1, so 1:1 pixels). lib/linux-frame.py (Python and
 *   GdkPixbuf, in the VM) then clears the trace of the CSD shadow GTK leaves
 *   in the squares outside the rounded corners and draws a 1 px frame along
 *   the outline (GNOME draws the window's edge as part of its shadow, outside
 *   the window), so the picture reads as a window on a white page too.
 * - The window is 1280x768 (NEO_SIZE), not 1280x800: the VM's screen is
 *   1280x800 and GNOME's top bar takes 32 px of it, and mutter keeps a new
 *   window inside the work area. It also maximizes a new window that covers
 *   most of it (org.gnome.mutter auto-maximize), and a maximized window has
 *   square corners: the script turns that setting off for the run and puts
 *   the old value back at the end. The picture does not depend on where the
 *   window is.
 * - The Preferences dialog's page switcher (eleven pages, at the bottom at
 *   the dialog's 760 px) ellipsizes some labels ("Text & C…"): that is how
 *   the app looks at this size, not a capture artefact.
 * - In-app toasts (someone joined, etc.) would be in the picture: the call
 *   picture waits 6 s after Ana is heard, and the chat lines are in the
 *   channel on screen (no toast). Check chat.png if the scene changes.
 * - pngquant and oxipng run if installed, as in web.mjs.
 */
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import net from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachScene, compress, control, execp, flag, has, sleep, startScene, stopScene } from './lib/common.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const VMDIR = join(ROOT, 'linux/vm')
const HERE = dirname(fileURLToPath(import.meta.url))

const OUT = resolve(flag('out', join(ROOT, 'docs/shots/linux')))
const LANE = flag('lane', process.env.SHOTS_LINUX_LANE ?? 'shots')
const RID = 'linux-arm64'
const HOSTNAME = 'demo.mumble-neo.test'
const LAST_LINE = 'Ready when you are!'
/** The main window's size (logical = physical pixels at the VM's scale 1). */
const SIZE = [1280, 768]
const PORTS = [47700, 47799]
/** libadwaita's window corner radius on GNOME 48 at scale 1 (lib/linux-frame.py). */
const CORNER_RADIUS = 15
const VERBOSE = !!process.env.SHOTS_VERBOSE

function log(msg) {
  console.log(`linux: ${msg}`)
}

// --- the VM --------------------------------------------------------------------------

function vmVar(expr) {
  return execFileSync('bash', ['-c', `. "${join(VMDIR, 'lib.sh')}"; ${expr}`]).toString().trim()
}

function vmRunning() {
  try {
    execFileSync('bash', ['-c', `. "${join(VMDIR, 'lib.sh')}"; linuxvm_running`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** bash in the VM, as neo (an SSH session: no display). */
const sh = (script, opts) => execp(join(VMDIR, 'ssh.sh'), [script], opts)
const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

let ip = ''
let home = ''
let base = ''
let runDir = ''
let appPath = ''

function scpOpts() {
  return ['-i', vmVar('echo "$NEO_LINUXVM_KEY"'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10']
}
const vmTarget = () => `${vmVar('echo "$NEO_LINUXVM_USER"')}@${ip}`
const scpFrom = (remote, local) => execp('scp', ['-q', ...scpOpts(), `${vmTarget()}:${remote}`, local])
const scpTo = (local, remote) => execp('scp', ['-q', ...scpOpts(), local, `${vmTarget()}:${remote}`])

// --- the build -----------------------------------------------------------------------

function git(...args) {
  return execFileSync('git', ['-C', ROOT, ...args]).toString().trim()
}

const DOTNET_ENV = 'DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_USE_MSBUILD_SERVER=0'

async function build() {
  if (has('no-build')) {
    const ok = await sh(`[ -x ${sq(appPath)} ] && echo yes || echo no`)
    if (!ok.includes('yes')) throw new Error(`${appPath} does not exist in the VM`)
    log(`using ${appPath} as it is`)
    return
  }
  const t0 = Date.now()
  log(`native libraries (dotnet/scripts/native.sh ${RID})`)
  await execp(join(ROOT, 'dotnet/scripts/native.sh'), [RID], { timeout: 1200000, inherit: VERBOSE }).catch((e) => {
    throw new Error(`native.sh failed (SHOTS_VERBOSE=1 shows its output): ${e.message}`)
  })
  const h = createHash('sha256')
  h.update(git('rev-parse', 'HEAD:linux'))
  h.update(git('rev-parse', 'HEAD:dotnet'))
  const natives = join(ROOT, 'dotnet/native', RID)
  for (const f of readdirSync(natives).filter((f) => f.endsWith('.so')).sort()) h.update(f).update(readFileSync(join(natives, f)))
  if (has('dirty')) h.update(execFileSync('git', ['-C', ROOT, 'diff', 'HEAD', '--', 'linux', 'dotnet'])).update(git('ls-files', '-o', '--exclude-standard', '--', 'linux', 'dotnet'))
  const stamp = h.digest('hex').slice(0, 32)
  const stampFile = `${base}/.shots-build`
  const have = await sh(`[ -x ${sq(appPath)} ] && [ -f ${sq(stampFile)} ] && cat ${sq(stampFile)}; true`)
  if (have.trim() === stamp) {
    log(`the build in ~/neo/${LANE} is current (${Math.round((Date.now() - t0) / 1000)} s)`)
    return
  }
  log(`sync to ~/neo/${LANE} and dotnet build (a cold build takes minutes)`)
  await execp(join(VMDIR, 'sync.sh'), [ROOT, LANE, ...(has('dirty') ? ['--dirty'] : [])], { timeout: 600000 })
  await sh(`set -e; cd ${sq(base)}; rm -f .shots-build; linux/native/build.sh >/dev/null; cd linux; ` +
    `${DOTNET_ENV} dotnet build src/Neo.Linux.App/Neo.Linux.App.csproj -c Debug -nodeReuse:false -clp:ErrorsOnly -v:q; ` +
    `echo ${sq(stamp)} > ${sq(stampFile)}`, { timeout: 1800000 })
  log(`built in ${Math.round((Date.now() - t0) / 1000)} s`)
}

// --- the app -------------------------------------------------------------------------

/** One app instance in the VM's GNOME session, its test-mode lines over TCP. */
class App {
  static next = Math.floor(Math.random() * 100)

  constructor(label, env) {
    this.label = label
    this.env = env
    this.port = PORTS[0] + (App.next++ % (PORTS[1] - PORTS[0] + 1))
    this.unit = `neo-shots-${LANE}-${label}`
    this.lines = []
    this.waiters = []
  }

  async start() {
    const vars = { ...this.env, NEO_TEST_CONTROL: `tcp:0.0.0.0:${this.port}` }
    const opts = ['-d', '-u', this.unit, '-l', `${runDir}/${this.label}.log`, '-C', runDir]
    for (const [k, v] of Object.entries(vars)) opts.push('-e', `${k}=${v}`)
    await execp(join(VMDIR, 'run-session.sh'), [...opts, '--', appPath], { timeout: 90000 })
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
    if (!this.socket) throw new Error(`the app (${this.label}) never answered on ${ip}:${this.port}; its log: ${runDir}/${this.label}.log`)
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
        if (VERBOSE) console.log(`    [${this.label}] ${line.slice(0, 160)}`)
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
    if (this.socket && !this.closed) {
      this.send('quit')
      await Promise.race([new Promise((r) => this.socket.once('close', r)), sleep(10000)])
      this.socket.destroy()
    }
    await execp(join(VMDIR, 'run-session.sh'), ['--stop', this.unit], { timeout: 30000 }).catch(() => undefined)
  }
}

/** Joins as Sam into Game night and waits until the picture would be complete. */
async function launch(info, label, env = {}) {
  const app = new App(label, {
    NEO_TEST_JOIN: `${HOSTNAME}:${info.port}/${info.channel}`,
    NEO_TEST_NAME: info.viewer,
    NEO_TEST_TOFU: 'accept',
    NEO_APPEARANCE: 'light',
    NEO_SIZE: SIZE.join(','),
    ...env,
  })
  await app.start()
  await app.waitFor('started', () => true, 60000)
  await app.waitFor('channel', (e) => e.name === info.channel.replace(/ /g, '_'), 60000)
  await app.waitFor('talking', (e) => e.name === 'Ana' && e.on === '1', 30000)
  return app
}

/** The app's own picture of its window (WindowShot), into OUT/<name>.png. */
async function shoot(app, name) {
  const raw = `${runDir}/${name}-raw.png`
  const remote = `${runDir}/${name}.png`
  const mark = app.lines.length
  app.send(`shot ${raw}`)
  const e = await app.waitFor('shot', (e) => e.path === raw, 20000, mark)
  const framed = await sh(`python3 ${sq(`${runDir}/linux-frame.py`)} ${sq(raw)} ${sq(remote)} ${CORNER_RADIUS}`)
  if (!/framed w=/.test(framed)) throw new Error(`linux-frame.py: ${framed}`)
  const path = join(OUT, `${name}.png`)
  await scpFrom(remote, path)
  if (has('debug')) await execp(join(VMDIR, 'shot.sh'), [join(OUT, `${name}-screen.png`)]).catch((err) => log(`no screen capture: ${err.message}`))
  compress(path)
  log(`${path} (${e.width}x${e.height}, ${Math.round(statSync(path).size / 1024)} KiB)`)
}

// --- main ----------------------------------------------------------------------------

/** gsettings over SSH: the session's bus (dconf writes go to neo's database either way). */
const SESSION_BUS = 'export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus;'

async function run() {
  mkdirSync(OUT, { recursive: true })
  let autoMax = ''
  const apps = []
  let info = null
  let startedVm = false
  const t0 = Date.now()
  try {
    if (!vmRunning()) {
      log('starting the VM (linux/vm/start.sh)')
      startedVm = true
      await execp(join(VMDIR, 'start.sh'), [], { timeout: 600000, inherit: VERBOSE })
      log(`the VM is up (${Math.round((Date.now() - t0) / 1000)} s)`)
    }
    ip = vmVar('linuxvm_ip')
    home = (await sh('echo "$HOME"', { timeout: 30000 }).catch((e) => {
      throw new Error(`the Linux VM does not answer over SSH (docs/linux.md, "Gotchas"): ${e.message}`)
    })).trim()
    base = `${home}/neo/${LANE}`
    runDir = `${base}/run/shots`
    appPath = `${base}/linux/src/Neo.Linux.App/bin/Debug/net9.0/MumbleNeo`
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

    // The guest: the demo name, the control ports, the session up, no leftovers.
    await execp(join(VMDIR, 'wait-session.sh'), ['120'], { timeout: 180000 })
    await sh(`set -e
gw=$(ip -4 route show default | awk '{print $3; exit}')
want="$gw ${HOSTNAME}"
if ! grep -qxF "$want" /etc/hosts; then
  grep -v '[[:space:]]${HOSTNAME.replace(/\./g, '\\.')}$' /etc/hosts > /tmp/neo-hosts.$$ || true
  echo "$want" >> /tmp/neo-hosts.$$
  sudo -n cp /tmp/neo-hosts.$$ /etc/hosts; rm -f /tmp/neo-hosts.$$
fi
if command -v firewall-cmd >/dev/null && ! sudo -n firewall-cmd --query-port=${PORTS[0]}-${PORTS[1]}/tcp >/dev/null 2>&1; then
  sudo -n firewall-cmd --add-port=${PORTS[0]}-${PORTS[1]}/tcp >/dev/null; fi
for u in $(systemctl --user list-units --all --plain --no-legend 'neo-shots-${LANE}-*' | awk '{print $1}'); do
  systemctl --user stop "$u"; systemctl --user reset-failed "$u"; done 2>/dev/null || true
pkill -f ${sq(`^${appPath}`)} 2>/dev/null || true
mkdir -p ${sq(runDir)}; find ${sq(runDir)} -mindepth 1 -delete`)
    await scpTo(join(HERE, 'lib/linux-frame.py'), `${runDir}/linux-frame.py`)
    autoMax = (await sh(`${SESSION_BUS} gsettings get org.gnome.mutter auto-maximize`)).trim()
    if (autoMax !== 'false') await sh(`${SESSION_BUS} gsettings set org.gnome.mutter auto-maximize false`)

    // Sam joins with no microphone input at all (test mode's virtual device): only Ana's ring is lit.
    const sam = await launch(info, 'sam')
    apps.push(sam)
    sam.send('window show')
    // Avatars decoded, the joins' toasts gone, the speaking ring steady.
    await sleep(6000)
    await shoot(sam, 'call')
    const mark = sam.lines.length
    await control(info, 'chat')
    await sam.waitFor('chat', (e) => e.text === LAST_LINE.replace(/ /g, '_'), 30000, mark)
    await sleep(2500)
    await shoot(sam, 'chat')

    sam.send('open-settings Voice')
    await sam.waitFor('settings', (e) => e.pane === 'Voice', 20000)
    await sleep(2500)
    await shoot(sam, 'settings')
    sam.send('close-settings')
    await sam.quit()
    apps.pop()
    log(`done in ${Math.round((Date.now() - t0) / 1000)} s`)
  } finally {
    for (const a of apps) await a.quit().catch(() => undefined)
    if (autoMax && autoMax !== 'false') await sh(`${SESSION_BUS} gsettings set org.gnome.mutter auto-maximize ${autoMax}`).catch(() => undefined)
    if (info) await control(info, 'auto-chat/on').catch(() => undefined)
    await stopScene()
    if (startedVm) {
      log('stopping the VM (it was stopped before)')
      await execp(join(VMDIR, 'stop.sh'), [], { timeout: 180000 }).catch((e) => log(`warning: stop.sh: ${e.message}`))
    }
  }
}

process.on('unhandledRejection', (e) => {
  console.error(`linux: ${e?.stack ?? e}`)
  process.exit(1)
})

// --- the lock ------------------------------------------------------------------------

if (process.env.SHOTS_LINUX_LOCKED !== '1') {
  // Everything below runs holding the VM's lock (docs/linux.md, "Using it").
  const wait = process.env.SHOTS_LINUX_LOCK_WAIT ?? '3600'
  const child = spawn(join(VMDIR, 'lock.sh'), ['-w', wait, '--', process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, SHOTS_LINUX_LOCKED: '1' },
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
} else {
  await run()
}
