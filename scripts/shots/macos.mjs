#!/usr/bin/env node
/**
 * Screenshots of the native macOS app (macos/, SwiftUI, "Mumble Neo.app";
 * the dist page's macOS tab) in the demo scene (scene.mjs,
 * docs/screenshots.md):
 *
 *   docs/shots/macos/call.png      the main window in Game night, Ana talking, no chat yet
 *   docs/shots/macos/chat.png      the same, after the conversation
 *   docs/shots/macos/settings.png  the Settings window, Voice
 *
 * Usage: node scripts/shots/macos.mjs [--port 18473] [--out DIR] [--dir neo-shots]
 *          [--no-build] [--dirty] [--debug]
 *   (or scripts/shots/run.sh macos [-- args]). SHOTS_VERBOSE=1 shows the
 *   scene's, the build's and the app's lines; --debug also keeps a capture of
 *   the VM's whole screen next to each picture (<name>-screen.png).
 *
 * How it works, for a maintainer:
 *
 * - The app runs only in the Tart VM mumble-neo-mac (docs/macos.md), never
 *   on this Mac. There are no macos/vm scripts, so this one does the VM work
 *   itself through `tart exec` (the image's guest agent: no password, and the
 *   commands run in admin's GUI session, so windows open there):
 *   - The whole run holds a lock (flock(2) through perl, as linux/vm/lock.sh,
 *     on ~/Library/Caches/mumble-neo-macvm/vm.lock), waiting up to
 *     SHOTS_MACOS_LOCK_WAIT s (default 3600).
 *   - A stopped VM is started (`tart run --no-graphics`, detached, its log
 *     in that cache dir) and stopped again at the end (`tart stop`); one
 *     that was running stays running. Only one VM fits on the 24 GB host:
 *     if the Linux (Tart) or Windows (UTM) VM is running, the script stops
 *     with an error before starting this one.
 *   - Tart plays the guest's sound on this Mac's speakers, and Ana talks all
 *     the time: the guest's output is muted (and its volume set to 0) as soon
 *     as the guest agent answers, before anything else, as `make macos-e2e`
 *     does. It is left muted.
 * - The copy: HEAD's macos/, server/, dotnet/scripts/, scripts/lib/ and
 *   scripts/shots/ (`git archive`; --dirty: the working tree, untracked files
 *   too) go into ~/<dir> in the guest (default ~/neo-shots, SHOTS_MACOS_DIR)
 *   through a staging directory and `rsync -rlc --delete`: by checksum and
 *   without the times (git archive stamps every file with the commit's time,
 *   which would make SwiftPM rebuild everything), dropping files HEAD no
 *   longer has (SwiftPM compiles every file in a target), keeping the build
 *   products (macos/.build, macos/build, macos/Frameworks, dotnet/native).
 *   This Mac's Rust server, core/target/release/mumble-neo (make server; a
 *   darwin/arm64 binary), goes to server/bin there.
 * - The build: the steps of `make macos` (macos/scripts/vpx.sh, libneo.sh,
 *   cache-guard.sh, `swift build`, bundle.sh). A stamp in the guest (the git
 *   trees of macos/, server/, dotnet/scripts/, scripts/lib/, plus the --dirty
 *   diff) skips it when nothing changed, so a new commit that does not touch
 *   them does not rebuild (the app then carries the older version string; no
 *   picture shows it). The first build takes a few minutes; the libvpx
 *   tarball is copied from ~/neo-mac-main when that tree has it. --no-build
 *   uses what is there.
 * - The scene runs IN THE GUEST, on loopback (scene.mjs from the copy, Go
 *   and Node from the guest's Homebrew; the bots are built there, from Go's
 *   cache after the first time). Not on this Mac, as the other scripts do:
 *   since macOS 15 an app needs the Local Network permission to reach
 *   another machine, the guest's NAT gateway included, and the first try
 *   raises "Allow tart-guest-agent to find devices on local networks?" in
 *   the guest (the app inherits the guest agent's identity), which an
 *   unattended run cannot answer; loopback is exempt. So --scene-url is not
 *   supported, and the conversation is posted with `chat` on the scene's
 *   stdin. The app connects to the name demo.mumble-neo.test, which this
 *   script maps to 127.0.0.1 in the guest's /etc/hosts (sudo -n works there;
 *   left in place). None of the three windows shows the address anyway: the
 *   toolbar shows the server's name.
 * - The app runs in test mode (docs/macos.md, "Test mode") as a child of
 *   `tart exec -i`: its neotest lines come back on that stdout, commands go
 *   to its stdin. NEO_TEST_JOIN joins as Sam straight into Game night,
 *   NEO_TEST_TOFU=accept answers the certificate sheet before it is drawn,
 *   NEO_APPEARANCE=light, NEO_FRAME places the 1280x800 window. Test mode
 *   also means: no Sparkle (the updater object is never made, so no prompt
 *   and no menu item), no Keychain (a fresh in-memory identity), no
 *   notifications. The settings picture is a second launch with
 *   NEO_SETTINGS=Voice (the app opens Settings on that pane by itself), after
 *   the first one quit.
 * - Microphone: test mode captures the guest's default input (the VM grants
 *   the microphone to the guest agent, whose children inherit it). That
 *   input hisses now and then (about -58 dBFS), enough for the automatic
 *   gate to open and light Sam's ring, so the guest's input volume is set to
 *   0 for the run (and put back at the end): Sam's ring stays dark while
 *   Ana's is lit.
 * - Focus: an app started from the guest agent may not activate itself
 *   (macOS 14's cooperative activation), and an inactive window is drawn
 *   grey (traffic lights, sidebar text, switches). mac-helper focus clicks
 *   an empty spot of the window's title bar before each picture, checks the
 *   app is now frontmost, and parks the pointer at the screen's left edge.
 *   A system dialog left on the guest's screen (one was, from a first
 *   attempt with the scene on this Mac) can cover that spot: the helper
 *   then fails loudly; restarting the VM clears it.
 * - The display: the guest's default mode is 1024x768 points (HiDPI), too
 *   small for a 1280x800 window. lib/mac-helper.swift switches it to
 *   1600x1000 points at 2x (3200x2000 pixels) for the login session, so the
 *   pictures are Retina (2x). At the end it asks for the permanent mode back
 *   (CGRestorePermanentDisplayConfiguration); macOS does not always honour
 *   that from another process, so on a VM that was already running the
 *   larger mode may stay until the guest logs out or restarts. A VM this
 *   script started is stopped anyway.
 * - Pictures: `screencapture -x -o -l <window id>` in the guest: the window
 *   only (whatever covers it), no shadow, transparent rounded corners, no
 *   cursor, no menu bar. The main window's id is the app's `neotest window
 *   id=`; the Settings window's comes from mac-helper (the app's on-screen
 *   windows by pid, CGWindowList). Other apps are hidden first (mac-helper
 *   hide-others: NSRunningApplication.hide, no Automation permission needed)
 *   so the window's translucent parts show the desktop, not a Terminal. The
 *   guest's user and computer names appear in none of the windows.
 * - In-app toasts (someone joined, etc.) would be in the picture: the call
 *   picture waits a few seconds after Ana is heard, and the chat lines are in
 *   the channel on screen (no toast). Check chat.png if the scene changes.
 * - pngquant and oxipng run if installed, as in web.mjs.
 */
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, openSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { compress, execp, flag, has, sleep } from './lib/common.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const VM = 'mumble-neo-mac'
const CACHE = join(homedir(), 'Library/Caches/mumble-neo-macvm')

const OUT = resolve(flag('out', join(ROOT, 'docs/shots/macos')))
const DIR = flag('dir', process.env.SHOTS_MACOS_DIR ?? 'neo-shots')
const HOSTNAME = 'demo.mumble-neo.test'
const LAST_LINE = 'Ready when you are!'
/** The display mode for the run (points @ pixels), and the main window's frame in points. */
const DISPLAY = '1600x1000@3200x2000'
const FRAME = [160, 110, 1280, 800]
/** What the build depends on. */
const SOURCES = ['macos', 'server', 'dotnet/scripts', 'scripts/lib']
const VERBOSE = !!process.env.SHOTS_VERBOSE

function log(msg) {
  console.log(`macos: ${msg}`)
}

const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`
const secs = (t0) => `${Math.round((Date.now() - t0) / 1000)} s`

// --- the VM --------------------------------------------------------------------------

/** A login shell in the guest (Homebrew's Go and Node on the PATH). */
const gsh = (script, opts) => execp('tart', ['exec', VM, 'zsh', '-lc', script], opts)

function vms() {
  const tart = JSON.parse(execFileSync('tart', ['list', '--format', 'json']).toString())
  let utm = ''
  try {
    utm = execFileSync('utmctl', ['list'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).toString()
  } catch {
    // UTM not running: no UTM VM is either
  }
  return {
    mac: tart.some((v) => v.Name === VM && v.Running),
    others: [
      ...tart.filter((v) => v.Name !== VM && v.Running).map((v) => `${v.Name} (Tart)`),
      ...utm.split('\n').filter((l) => /\sstarted\s/.test(l)).map((l) => `${l.trim().split(/\s+/).pop()} (UTM)`),
    ],
  }
}

async function startVm() {
  const others = vms().others
  if (others.length) throw new Error(`another VM is running (${others.join(', ')}); only one fits on this host: stop it first`)
  mkdirSync(CACHE, { recursive: true })
  const out = openSync(join(CACHE, 'tart-run.log'), 'a')
  spawn('tart', ['run', VM, '--no-graphics'], { detached: true, stdio: ['ignore', out, out] }).unref()
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    try {
      await execp('tart', ['exec', VM, 'true'], { timeout: 10000 })
      return
    } catch {
      await sleep(2000)
    }
  }
  throw new Error(`the VM's guest agent did not answer within 300 s (log: ${join(CACHE, 'tart-run.log')})`)
}

async function mute() {
  await execp('tart', ['exec', VM, 'osascript', '-e', 'set volume output muted true', '-e', 'set volume output volume 0'], { timeout: 30000 })
}

/** A guest file into a local one. */
function fetchFile(remote, local) {
  return execp('bash', ['-c', `tart exec ${VM} cat ${sq(remote)} > ${sq(local)}`], { timeout: 60000 })
}

/** A local file into the guest. */
function putFile(local, remote) {
  return execp('bash', ['-c', `tart exec -i ${VM} sh -c ${sq(`cat > ${sq(remote)}`)} < ${sq(local)}`], { timeout: 120000 })
}

// --- the copy and the build ----------------------------------------------------------

function git(...args) {
  return execFileSync('git', ['-C', ROOT, ...args]).toString().trim()
}

/** The tree into ~/<dir> in the guest (see the top of this file), then the server binary. */
async function sync(base) {
  const paths = [...SOURCES, 'scripts/shots'].join(' ')
  const tar = has('dirty')
    ? `git -C ${sq(ROOT)} ls-files -z -co --exclude-standard -- ${paths} | (cd ${sq(ROOT)} && tar --null -T - -cf -)`
    : `git -C ${sq(ROOT)} archive --format=tar HEAD ${paths}`
  const unpack = `set -e; mkdir -p ${sq(base)}; s=$(mktemp -d ${sq(`${base}.stage.`)}XXXXXX); tar -xf - -C "$s"; echo "$s"`
  const stage = (await execp('bash', ['-o', 'pipefail', '-c', `${tar} | tart exec -i ${VM} zsh -c ${sq(unpack)}`], { timeout: 300000 })).trim().split('\n').pop()
  if (!stage.startsWith(`${base}.stage.`)) throw new Error(`the copy into the VM failed: ${stage}`)
  const keep = ['/macos/.build', '/macos/build', '/macos/Frameworks', '/dotnet/native', '/server/bin', '/run', '/.shots-build']
  await gsh(`set -e
rsync -rlc --delete ${keep.map((e) => `--exclude ${sq(e)}`).join(' ')} ${sq(`${stage}/`)} ${sq(`${base}/`)}
. ${sq(`${base}/scripts/lib/safe-rm.sh`)}; safe_rm_dir ${sq(stage)} ${sq(dirname(base))}
mkdir -p ${sq(`${base}/server/bin`)} ${sq(`${base}/run`)}`, { timeout: 300000 })
  // The production Rust server this Mac built; the guest's scene is told to
  // run it from server/bin (kept across syncs).
  const bin = join(process.env.CARGO_TARGET_DIR || join(ROOT, 'core/target'), 'release/mumble-neo')
  if (!existsSync(bin)) throw new Error(`${bin} does not exist; run: make server`)
  await putFile(bin, `${base}/server/bin/mumble-neo`)
  await gsh(`chmod +x ${sq(`${base}/server/bin/mumble-neo`)}`)
}

async function build(base) {
  const app = `${base}/macos/build/Mumble Neo.app/Contents/MacOS/MumbleNeo`
  if (has('no-build')) {
    const ok = await gsh(`[ -x ${sq(app)} ] && echo yes || echo no`)
    if (!ok.includes('yes')) throw new Error(`${app} does not exist in the VM`)
    log(`using ${app} as it is`)
    return app
  }
  const t0 = Date.now()
  const h = createHash('sha256')
  for (const p of SOURCES) h.update(git('rev-parse', `HEAD:${p}`))
  if (has('dirty')) h.update(execFileSync('git', ['-C', ROOT, 'diff', 'HEAD', '--', ...SOURCES])).update(git('ls-files', '-o', '--exclude-standard', '--', ...SOURCES))
  const stamp = h.digest('hex').slice(0, 32)
  const stampFile = `${base}/.shots-build`
  const have = await gsh(`[ -x ${sq(app)} ] && [ -f ${sq(stampFile)} ] && cat ${sq(stampFile)}; true`)
  if (have.trim() === stamp) {
    log(`the build in ~/${DIR} is current`)
    return app
  }
  log(`building in ~/${DIR} (the first build takes a few minutes)`)
  const version = git('describe', '--tags', '--always')
  let tag = '0.0.0'
  try {
    tag = git('describe', '--tags', '--abbrev=0').replace(/^v/, '')
  } catch {
    // no tag yet
  }
  await gsh(`set -e
rm -f ${sq(stampFile)}
cd ${sq(base)}
if [ ! -d dotnet/native/src/libvpx-1.17.0 ] && [ -d ~/neo-mac-main/dotnet/native/src ]; then
  mkdir -p dotnet/native; cp -Rc ~/neo-mac-main/dotnet/native/src dotnet/native/; fi
macos/scripts/vpx.sh
LIBNEO_VERSION=${sq(version)} macos/scripts/libneo.sh
macos/scripts/cache-guard.sh
(cd macos && swift build -q)
NEO_VERSION=${sq(tag)} NEO_BUILD=${sq(git('rev-list', '--count', 'HEAD'))} macos/scripts/bundle.sh
echo ${sq(stamp)} > ${sq(stampFile)}`, { timeout: 3600000, inherit: VERBOSE }).catch((e) => {
    throw new Error(`the build in the VM failed (SHOTS_VERBOSE=1 shows its output): ${e.message}`)
  })
  log(`built in ${secs(t0)}`)
  return app
}

// --- the scene, in the guest ---------------------------------------------------------

class GuestScene {
  constructor(base, port) {
    this.base = base
    this.port = port
  }

  start() {
    return new Promise((res, rej) => {
      this.proc = spawn('tart', ['exec', '-i', VM, 'zsh', '-lc',
        `cd ${sq(this.base)} && exec node scripts/shots/scene.mjs --port ${this.port} --server-bin server/bin/mumble-neo --no-auto-chat`], { stdio: ['pipe', 'pipe', 'pipe'] })
      this.proc.stdin.on('error', () => undefined)
      this.proc.on('exit', (code) => rej(new Error(`the scene exited (${code}) before it was ready (SHOTS_VERBOSE=1 shows its lines)`)))
      const echo = (line) => {
        if (VERBOSE) console.log(`  ${line}`)
      }
      createInterface({ input: this.proc.stderr }).on('line', echo)
      createInterface({ input: this.proc.stdout }).on('line', (line) => {
        if (line.startsWith('SCENE READY ')) res(JSON.parse(line.slice('SCENE READY '.length)))
        else echo(line)
      })
    })
  }

  /** Posts the conversation (the scene's stdin word). */
  chat() {
    this.proc.stdin.write('chat\n')
  }

  async stop() {
    if (!this.proc) return
    this.proc.removeAllListeners('exit')
    // SIGTERM: the scene stops the bots and the server and removes its temporary directory.
    await gsh(`pkill -TERM -f ${sq(`scripts/shots/scene.mjs --port ${this.port} `)}; true`, { timeout: 30000 }).catch(() => undefined)
    await Promise.race([new Promise((r) => this.proc.once('exit', r)), sleep(8000)])
    if (this.proc.exitCode === null) this.proc.kill('SIGTERM')
  }
}

// --- the app -------------------------------------------------------------------------

/** One app instance in the guest's GUI session: test mode over tart exec's stdin and stdout. */
class App {
  constructor(label, path, env) {
    this.label = label
    this.path = path
    this.env = env
    this.lines = []
    this.waiters = []
  }

  start() {
    const vars = Object.entries(this.env).map(([k, v]) => `${k}=${v}`)
    this.proc = spawn('tart', ['exec', '-i', VM, '/usr/bin/env', ...vars, this.path], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc.stdin.on('error', () => undefined)
    createInterface({ input: this.proc.stdout }).on('line', (line) => {
      line = line.replace(/\r$/, '')
      this.lines.push(line)
      if (VERBOSE) console.log(`    [${this.label}] ${line.slice(0, 160)}`)
      for (const w of [...this.waiters]) if (w.test(line)) w.done(line)
    })
    createInterface({ input: this.proc.stderr }).on('line', (line) => {
      if (VERBOSE) console.log(`    [${this.label} stderr] ${line.slice(0, 200)}`)
    })
    this.proc.on('exit', () => {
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
          line ? res(App.parse(line)) : rej(new Error(`the app (${this.label}) exited while waiting for "${word}"`))
        },
      }
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w)
        rej(new Error(`the app (${this.label}) did not say "${word}" within ${timeout / 1000} s; its last lines:\n  ${this.lines.slice(-12).join('\n  ')}`))
      }, timeout)
      this.waiters.push(w)
    })
  }

  /** The last `talking` line for a name says on=1. */
  talking(name) {
    const last = this.lines.filter((l) => l.startsWith('neotest talking ')).map(App.parse).filter((e) => e.name === name).pop()
    return last?.on === '1'
  }

  send(line) {
    this.proc.stdin.write(`${line}\n`)
  }

  async quit() {
    if (this.proc && !this.closed) {
      this.send('quit')
      await Promise.race([new Promise((r) => this.proc.once('exit', r)), sleep(10000)])
      if (!this.closed) this.proc.kill('SIGTERM')
    }
    await gsh(`pkill -f ${sq(`^${this.path}`)} 2>/dev/null; true`, { timeout: 30000 }).catch(() => undefined)
  }
}

let runDir = ''
const helper = (args) => gsh(`${sq(`${runDir}/mac-helper`)} ${args}`, { timeout: 60000 })

async function launch(info, label, path, env = {}) {
  const app = new App(label, path, {
    NEO_TEST_JOIN: `${HOSTNAME}:${info.port}/${info.channel}`,
    NEO_TEST_NAME: info.viewer,
    NEO_TEST_TOFU: 'accept',
    NEO_APPEARANCE: 'light',
    NEO_FRAME: FRAME.join(','),
    ...env,
  })
  app.start()
  app.started = await app.waitFor('started', () => true, 60000)
  app.window = (await app.waitFor('window', () => true, 30000)).id
  await app.waitFor('channel', (e) => e.name === info.channel.replace(/ /g, '_'), 60000)
  await app.waitFor('talking', (e) => e.name === 'Ana' && e.on === '1', 30000)
  return app
}

/** screencapture of one window in the guest, into OUT/<name>.png. */
async function shoot(name, windowId) {
  const remote = `${runDir}/${name}.png`
  // Active and key, or the window draws its inactive (grey) look.
  await helper(`focus ${windowId}`)
  await sleep(800)
  const size = await gsh(`rm -f ${sq(remote)}; screencapture -x -o -l${windowId} ${sq(remote)} && sips -g pixelWidth -g pixelHeight ${sq(remote)} | awk '/pixel/ {print $2}' | paste -sd x -`, { timeout: 30000 })
  const path = join(OUT, `${name}.png`)
  await fetchFile(remote, path)
  if (has('debug')) {
    await gsh(`screencapture -x ${sq(`${runDir}/${name}-screen.png`)}`)
    await fetchFile(`${runDir}/${name}-screen.png`, join(OUT, `${name}-screen.png`))
  }
  compress(path)
  log(`${path} (${size.trim()}, ${Math.round(statSync(path).size / 1024)} KiB)`)
}

/** The Settings window of an app instance (its on-screen window other than the main one). */
async function settingsWindow(app) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const out = await helper(`windows ${app.started.pid}`)
    const wins = out.trim().split('\n').filter(Boolean).map((l) => {
      const [id, layer, , , w, h, ...name] = l.split(' ')
      return { id, layer: Number(layer), w: Number(w), h: Number(h), name: name.join(' ') }
    })
    const s = wins.find((w) => w.id !== app.window && w.layer === 0 && w.w > 400 && w.h > 300)
    if (s) return s
    await sleep(500)
  }
  throw new Error('the Settings window did not open')
}

// --- main ----------------------------------------------------------------------------

async function run() {
  mkdirSync(OUT, { recursive: true })
  const apps = []
  let scene = null
  let startedVm = false
  let oldDisplay = ''
  let oldInput = ''
  const t0 = Date.now()
  try {
    if (!vms().mac) {
      log('starting the VM (tart run --no-graphics)')
      startedVm = true
      await startVm()
      log(`the VM is up (${secs(t0)})`)
    }
    // Before anything can make a sound.
    await mute()
    const home = (await gsh('echo "$HOME"', { timeout: 30000 })).trim()
    const base = `${home}/${DIR}`
    runDir = `${base}/run`
    await sync(base)
    const appPath = await build(base)

    // The guest: the GUI session up, the demo name, the helper, no leftovers.
    await gsh(`set -e
for i in $(seq 1 120); do pgrep -qx Dock && pgrep -qx Finder && break; sleep 1; done
want="127.0.0.1 ${HOSTNAME}"
if ! grep -qxF "$want" /etc/hosts; then
  grep -v '[[:space:]]${HOSTNAME.replace(/\./g, '\\.')}$' /etc/hosts > /tmp/neo-hosts.$$ || true
  echo "$want" >> /tmp/neo-hosts.$$
  sudo -n cp /tmp/neo-hosts.$$ /etc/hosts; rm -f /tmp/neo-hosts.$$
  sudo -n dscacheutil -flushcache || true
fi
pkill -f ${sq(`^${appPath}`)} 2>/dev/null || true
pkill -TERM -f 'scripts/shots/scene.mjs' 2>/dev/null || true
cd ${sq(runDir)}
if [ ! -x mac-helper ] || ! cmp -s ../scripts/shots/lib/mac-helper.swift .mac-helper.built; then
  swiftc -O -o mac-helper ../scripts/shots/lib/mac-helper.swift && cp ../scripts/shots/lib/mac-helper.swift .mac-helper.built
fi`, { timeout: 300000 })

    const port = Number(flag('port', process.env.SHOTS_PORT ?? 18473))
    log(`starting the scene in the VM on port ${port}`)
    scene = new GuestScene(base, port)
    const info = await scene.start()

    oldDisplay = (await helper('display')).trim()
    if (oldDisplay !== DISPLAY) {
      log(`display ${oldDisplay} -> ${DISPLAY}`)
      await helper(`display ${DISPLAY}`)
      await sleep(2000)
    }
    // Every other app out of sight: the window's translucent parts show what is behind it.
    await helper('hide-others')
    // The VM's microphone hisses now and then, enough to open Sam's automatic gate (and light his
    // ring): its input volume goes to 0 for the run, and back at the end.
    oldInput = (await gsh(`osascript -e 'input volume of (get volume settings)'`)).trim()
    await gsh(`osascript -e 'set volume input volume 0'`)

    const sam = await launch(info, 'sam', appPath)
    apps.push(sam)
    // Avatars decoded, the joins' toasts gone, the speaking ring steady.
    await sleep(6000)
    for (let i = 0; i < 20 && !sam.talking('Ana'); i++) await sleep(250)
    await shoot('call', sam.window)
    const mark = sam.lines.length
    scene.chat()
    await sam.waitFor('chat', (e) => e.text === LAST_LINE.replace(/ /g, '_'), 30000, mark)
    await sleep(2500)
    await shoot('chat', sam.window)
    await sam.quit()
    apps.pop()

    // Settings opens on Voice by itself (NEO_SETTINGS) in a second launch.
    await sleep(1500)
    const second = await launch(info, 'settings', appPath, { NEO_SETTINGS: 'Voice' })
    apps.push(second)
    const win = await settingsWindow(second)
    await sleep(3000)
    await shoot('settings', win.id)
    await second.quit()
    apps.pop()
    log(`done in ${secs(t0)}`)
  } finally {
    for (const a of apps) await a.quit().catch(() => undefined)
    if (scene) await scene.stop()
    if (/^\d+$/.test(oldInput)) await gsh(`osascript -e 'set volume input volume ${oldInput}'`).catch(() => undefined)
    if (oldDisplay && oldDisplay !== DISPLAY && !startedVm) {
      const now = (await helper('display restore').catch((e) => e.message)).trim()
      if (now !== oldDisplay) log(`note: the guest's display stays ${now} until it logs out or restarts (it was ${oldDisplay})`)
    }
    if (startedVm) {
      log('stopping the VM (it was stopped before)')
      await execp('tart', ['stop', VM], { timeout: 180000 }).catch((e) => log(`warning: tart stop: ${e.message}`))
    }
  }
}

process.on('unhandledRejection', (e) => {
  console.error(`macos: ${e?.stack ?? e}`)
  process.exit(1)
})

// --- the lock ------------------------------------------------------------------------

if (process.env.SHOTS_MACOS_LOCKED !== '1') {
  // Everything below runs holding the VM's lock (as linux/vm/lock.sh: flock through perl).
  mkdirSync(CACHE, { recursive: true })
  const wait = Number(process.env.SHOTS_MACOS_LOCK_WAIT ?? 3600)
  const child = spawn('perl', ['-MFcntl=:flock,F_SETFD,FD_CLOEXEC', '-MPOSIX=:sys_wait_h', '-e', `
    my ($file, $wait, @cmd) = @ARGV;
    open(my $fh, "+>>", $file) or die "macos.mjs: $file: $!\\n";
    fcntl($fh, F_SETFD, FD_CLOEXEC);
    my $start = time; my $told = 0;
    until (flock($fh, LOCK_EX | LOCK_NB)) {
      if (!$told) { seek($fh, 0, 0); my $who = <$fh> // "?"; chomp $who; print STDERR "macos: waiting for $file (held by $who)\\n"; $told = 1 }
      if (time - $start >= $wait) { print STDERR "macos: gave up waiting for the VM lock after \${wait}s\\n"; exit 75 }
      select(undef, undef, undef, 0.5);
    }
    truncate($fh, 0); seek($fh, 0, 0); syswrite($fh, "pid $$ since " . localtime() . ": @cmd\\n");
    my $pid = fork() // die "fork: $!\\n";
    if ($pid == 0) { exec { $cmd[0] } @cmd or POSIX::_exit(127) }
    $SIG{$_} = sub { kill $_[0], $pid } for qw(TERM INT HUP);
    while (waitpid($pid, 0) == -1) { last unless $!{EINTR} }
    exit(WIFEXITED($?) ? WEXITSTATUS($?) : 128 + WTERMSIG($?));
  `, join(CACHE, 'vm.lock'), String(wait), process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, SHOTS_MACOS_LOCKED: '1' },
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
} else {
  await run()
}
