/**
 * The shared driver of the native apps' end-to-end suites
 * (macos/test/e2e-voice.mjs, ios/test/e2e-voice.mjs, windows/test/e2e-voice.mjs,
 * linux/test/e2e-voice.mjs): a native app in its test mode against the
 * server web/integration/run.sh starts and headless
 * Chromium web clients (harness.mjs, tap.mjs, e2ee-checks.mjs).
 *
 * The app is driven through its test mode (macos/Sources/NeoTestMode/TestMode.swift,
 * dotnet/src/Neo.Shell/TestModeCore.cs, windows/src/Neo.App/TestMode.cs and
 * linux/src/Neo.Linux.App/TestMode.cs): it joins by itself (NEO_TEST_JOIN),
 * trusts the dev server's self-signed certificate (NEO_TEST_TOFU=accept),
 * plays a 1100 Hz tone as its voice (NEO_TEST_TONE_HZ), records what it
 * hears (NEO_TEST_RECORD, a float WAV), reports "neotest <word> k=v …" lines
 * and takes one command per line.
 *
 * `NativeApp` is one app instance; how it runs is its transport:
 *
 *   - `LocalProcess` (the Mac, inside the Tart VM): a child process, lines on
 *     its stdout, commands on its stdin, the recording read from disk,
 *     screenshots with `screencapture -l`.
 *   - `RemoteTcp` (Windows, the app in the UTM VM, the suite on the host):
 *     started in the VM's desktop through windows/vm/run-interactive.ps1
 *     with NEO_TEST_CONTROL=tcp:0.0.0.0:<port>; lines and commands over
 *     that TCP connection; the recording's tail over it too ("record-tail");
 *     screenshots with the app's "shot <path>" (PrintWindow), fetched by scp;
 *     the exit code and stderr from run-interactive's output folder.
 *   - `LinuxVm` (Linux, the app in the Tart VM mumble-neo-linux, the suite on
 *     the host): RemoteTcp's connection, started in the VM's GNOME session
 *     through linux/vm/run-session.sh; screenshots with the app's "shot"
 *     (GTK draws its own window), fetched by scp; the exit code and output
 *     from files in ~/neo/<lane>/run.
 *   - `IosSimulator` (the iPhone app, on the host's iOS simulators): started
 *     with `xcrun simctl launch --console` (its stdout comes back through
 *     simctl), commands through a FIFO in the app's data container
 *     (NEO_TEST_STDIN), the recording and avatar files in that container,
 *     screenshots of the simulator's screen (`simctl io screenshot`). One
 *     app per simulator: a pool of booted devices (IOS_SIM_IDS), one per
 *     instance running at once.
 *
 * What a platform's app can do beyond the Mac's words is PLATFORM_CAPS.
 *
 * The steps (numbered as in the Windows plan; the Mac runs them all, in its
 * historical order):
 *
 *   1  QUIC: voice both ways with a web client, end-to-end encrypted
 *   2  chat (lane 3.1)
 *   3  whisper, shout, a held target key, listening, local volume (lanes 2, 3.3)
 *   4  server restart: the app reconnects and Restore re-applies channel and mute
 *   5  relay forced on both sides
 *   6  avatars and comments (lane 3.5)
 *   7  push to talk, mute, deafen (lane 3.2)
 *   8  camera video (PLATFORM_CAPS.camera; the Mac, the iPhone, Linux and Windows)
 *   identity: register, link codes, the admin token (lane 3.4)
 *
 * Each step is `async (ctx) => …` with `ctx = { h, args, ctl, launch, shot,
 * prefix, name, caps, root, state }` (caps: PLATFORM_CAPS): `state` carries what a later step needs (the
 * QUIC app, bob), so a platform can run a subset and a step brings up what
 * is missing.
 */
import { spawn, execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, copyFileSync, openSync, writeSync, closeSync, unlinkSync, constants as fsConstants } from 'node:fs'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RUN, sleep } from './harness.mjs'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from './e2ee-checks.mjs'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * The app's voice. Far from every fixture tone (300, 440, 660, 900, 1760,
 * 2100, 2640 Hz), so tap.mjs attributes it cleanly, and where clear Opus of
 * it stands out well in e2ee-checks' eavesdrop measure (its positive
 * control: 11.4x at 1100 Hz, but under the 8x bar at 1250 and 1350 Hz).
 */
export const TONE_HZ = 1100
/** The alice and bob fixtures' tones (web/integration/wav.mjs). */
export const ALICE = [440, 1760]
export const BOB = [660, 2640]

/**
 * The web listeners play what they hear without per-voice noise removal:
 * the app's voice here is a steady sine, which RNNoise (outputDenoise, on by
 * default) rightly learns as noise and removes within seconds. The suite
 * tests the transport, the encryption and the routing, not the denoiser.
 */
export const NO_DENOISE = async (page) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('mumble-neo:settings:v1')) {
      localStorage.setItem('mumble-neo:settings:v1', JSON.stringify({ version: 12, settings: { outputDenoise: false } }))
    }
  })
}

const underscored = (s) => s.replace(/[ \n]/g, '_')

// ── transports ──────────────────────────────────────────────────────────────

/** The app as a child process of the suite (the Mac). */
export class LocalProcess {
  /** @param {string} app the executable */
  constructor(app) {
    this.app = app
  }

  /** Where the app writes its recording. */
  recordPath(label) {
    return join(mkdtempSync(join(tmpdir(), 'neo-native-e2e-')), `${label}.wav`)
  }

  start(env, { onLine, onExit, onStderr }) {
    this.proc = spawn(this.app, [], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc.on('exit', (code, signal) => onExit({ code, signal }))
    let buf = ''
    this.proc.stdout.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
    })
    this.proc.stderr.on('data', (d) => onStderr(d.toString().split('\n').filter(Boolean)))
  }

  write(line) {
    this.proc.stdin.write(`${line}\n`)
  }

  kill() {
    this.proc.kill('SIGKILL')
  }

  /** The last `seconds` of the recording: { rate, samples: Float32Array } or { error }. */
  async tail(record, seconds) {
    if (!existsSync(record)) return { error: 'no recording' }
    const d = readFileSync(record)
    if (d.length <= 44) return { error: 'empty recording' }
    const rate = d.readUInt32LE(24)
    const n = Math.floor((d.length - 44) / 4)
    const take = Math.min(n, Math.floor(rate * seconds))
    const x = new Float32Array(take)
    for (let i = 0; i < take; i++) x[i] = d.readFloatLE(44 + (n - take + i) * 4)
    return { rate, samples: x }
  }

  /** screencapture of one window (the app's main window, or a sheet) into `out`. */
  async windowShot(app, id, out) {
    if (!id || id === '-') return null
    try {
      execFileSync('screencapture', ['-x', '-o', `-l${id}`, out], { stdio: 'ignore', timeout: 15000 })
      return existsSync(out) ? out : null
    } catch {
      return null
    }
  }

  async screenshot(app, out) {
    return this.windowShot(app, app.window, out)
  }

  /** A local file as the app sees it. */
  async putFile(local) {
    return local
  }

  async finish() {}
}

/**
 * The iPhone app on an iOS simulator of the host (ios/test/e2e-voice.mjs).
 * A simulator runs one instance of an app, so each transport takes a free
 * device from `IosSimulator.devices` (booted, the app installed) for as
 * long as its app runs. The app's stdout comes through `simctl launch
 * --console`; the simulator gives it no stdin, so the commands go through a
 * FIFO in its data container (NEO_TEST_STDIN, read by NeoTestMode). Its
 * recording, and files it must open, live in that container too.
 */
export class IosSimulator {
  /** UDIDs of the booted simulators to run apps on. */
  static devices = []
  static busy = new Set()
  static BUNDLE = 'org.thenets.mumbleneo.ios'

  constructor() {
    this.id = IosSimulator.devices.find((d) => !IosSimulator.busy.has(d))
    if (!this.id) throw new Error(`no free iOS simulator for another app instance (${IosSimulator.devices.length} in IOS_SIM_IDS, all in use)`)
    IosSimulator.busy.add(this.id)
    this.data = execFileSync('xcrun', ['simctl', 'get_app_container', this.id, IosSimulator.BUNDLE, 'data']).toString().trim()
    this.tmp = join(this.data, 'tmp')
    mkdirSync(this.tmp, { recursive: true })
    this.sawQuit = false
  }

  recordPath(label) {
    this.label = `${label}-${RUN}`
    return join(this.tmp, `${this.label}.wav`)
  }

  start(env, { onLine, onExit, onStderr }) {
    this.fifo = join(this.tmp, `${this.label}.ctl`)
    if (existsSync(this.fifo)) unlinkSync(this.fifo)
    execFileSync('mkfifo', [this.fifo])
    // Read-write: the open does not wait for the app (a FIFO opened for
    // writing alone blocks until a reader comes), and what is written before
    // the app opens it waits in the pipe. Closing it is the app's EOF.
    this.fd = openSync(this.fifo, fsConstants.O_RDWR)
    const vars = { ...env, NEO_TEST_STDIN: this.fifo, NEO_TEST_SILENT: '1' }
    const childEnv = { ...process.env }
    for (const [k, v] of Object.entries(vars)) childEnv[`SIMCTL_CHILD_${k}`] = String(v)
    this.proc = spawn('xcrun', ['simctl', 'launch', '--console', '--terminate-running-process', this.id, IosSimulator.BUNDLE],
      { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    this.proc.on('exit', (code, signal) => {
      this.release()
      // simctl exits 0 whenever the app ends; a clean quit is one that said so.
      onExit(this.sawQuit && code === 0 ? { code: 0, signal: null } : { code: code === 0 ? null : code, signal: signal ?? 'exited without "neotest quit"' })
    })
    let buf = ''
    this.proc.stdout.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (line === 'neotest quit') this.sawQuit = true
        onLine(line)
      }
    })
    this.proc.stderr.on('data', (d) => onStderr(d.toString().split('\n').filter(Boolean)))
  }

  write(line) {
    if (this.fd != null) writeSync(this.fd, `${line}\n`)
  }

  kill() {
    try {
      execFileSync('xcrun', ['simctl', 'terminate', this.id, IosSimulator.BUNDLE], { stdio: 'ignore', timeout: 15000 })
    } catch {
      /* not running */
    }
    this.proc?.kill('SIGKILL')
  }

  release() {
    if (this.fd != null) closeSync(this.fd)
    this.fd = null
    if (this.fifo && existsSync(this.fifo)) unlinkSync(this.fifo)
    IosSimulator.busy.delete(this.id)
  }

  tail(record, seconds) {
    return LocalProcess.prototype.tail.call(this, record, seconds)
  }

  /** The simulator's whole screen (an iPhone app has one window; sheets are in it). */
  async screenshot(app, out) {
    try {
      execFileSync('xcrun', ['simctl', 'io', this.id, 'screenshot', out], { stdio: 'ignore', timeout: 20000 })
      return existsSync(out) ? out : null
    } catch {
      return null
    }
  }

  async windowShot(app, id, out) {
    return this.screenshot(app, out)
  }

  /** A copy in the app's container (it may not open the suite's temporary files). */
  async putFile(local) {
    const dest = join(this.tmp, basename(local))
    copyFileSync(local, dest)
    return dest
  }

  async finish() {}
}

/** The Windows VM's ssh helpers (windows/vm/lib.sh), for the remote transport. */
export class WindowsVm {
  constructor({ lane = process.env.WINDOWS_LANE || 'e2e', app } = {}) {
    this.lane = lane
    this.dir = join(ROOT, 'windows/vm')
    this.ip = execFileSync('bash', ['-c', `. "${join(this.dir, 'lib.sh')}"; winvm_ip`]).toString().trim()
    this.user = process.env.NEO_WINVM_USER || 'neo'
    this.key = process.env.NEO_WINVM_KEY || join(homedir(), '.ssh/neo_winvm_ed25519')
    this.ssh = ['-i', this.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10']
    this.base = `C:\\neo\\${lane}`
    this.app = app || process.env.WINDOWS_APP || `${this.base}\\windows\\publish\\win-arm64\\MumbleNeo.exe`
    this.runDir = `${this.base}\\run`
  }

  /** PowerShell in the VM (windows/vm/ssh.sh): stdout, or throws with stderr. */
  ps(script, { timeout = 60000 } = {}) {
    return new Promise((resolve, reject) => {
      execFile(join(this.dir, 'ssh.sh'), [script], { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message.split('\n')[0]}: ${stderr.toString().trim().slice(-400)}`))
        else resolve(stdout.toString())
      })
    })
  }

  /** run-interactive.ps1 -NoWait: the command runs in neo's desktop session (elevated unless `limited`). */
  runInteractive(command, outDir, { limited = false } = {}) {
    return new Promise((resolve, reject) => {
      execFile(join(this.dir, 'ssh.sh'), ['-f', join(this.dir, 'run-interactive.ps1'), '-Command', command, '-NoWait', '-OutDir', outDir, ...(limited ? ['-Limited'] : [])],
        { timeout: 90000 }, (err, stdout, stderr) => (err ? reject(new Error(`run-interactive: ${stderr.toString().trim() || err.message}`)) : resolve(stdout.toString())))
    })
  }

  /** scp a file out of the VM (a Windows path) into `local`. */
  fetch(remote, local) {
    return new Promise((resolve) => {
      execFile('scp', ['-q', ...this.ssh, `${this.user}@${this.ip}:${remote.replace(/\\/g, '/')}`, local], { timeout: 60000 },
        (err) => resolve(err ? null : local))
    })
  }

  /** scp a file into the VM (a Windows path). */
  put(local, remote) {
    return new Promise((resolve, reject) => {
      execFile('scp', ['-q', ...this.ssh, local, `${this.user}@${this.ip}:${remote.replace(/\\/g, '/')}`], { timeout: 60000 },
        (err, _o, stderr) => (err ? reject(new Error(`scp: ${stderr}`)) : resolve(remote)))
    })
  }

  /** Stop the lane's app instances (left over from a run that died) and empty its run folder. */
  async reset() {
    const app = this.app.replace(/'/g, "''")
    await this.ps(`Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${app}' } | Stop-Process -Force -ErrorAction SilentlyContinue; ` +
      `Start-Sleep -Milliseconds 500; Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '${this.runDir}'; ` +
      `New-Item -Force -ItemType Directory '${this.runDir}\\shots' | Out-Null; ` +
      // The control ports' firewall opening (idempotent): the VM's firewall drops unknown inbound TCP.
      `if (-not (Get-NetFirewallRule -Name neo-test-control -ErrorAction SilentlyContinue)) { ` +
      `New-NetFirewallRule -Name neo-test-control -DisplayName 'Mumble Neo test control (e2e)' -Direction Inbound -Protocol TCP ` +
      `-LocalPort ${RemoteTcp.PORTS[0]}-${RemoteTcp.PORTS[1]} -Action Allow -Profile Any | Out-Null }; exit 0`)
  }
}

/** Test-mode words a reconnect does not send again: they would act twice (a message, a key, an upload). */
const NO_RESEND = new Set(['say', 'dm', 'register', 'linkcode', 'comment', 'avatar', 'press', 'sendkey', 'key', 'globalkey',
  'toast-click', 'tray-pick', 'ui-block', 'admin', 'quit', 'control-blackhole', 'control-reset'])

/**
 * The app in the Windows VM, driven over TCP from the host. Each instance
 * gets its own control port (47600..47699, opened in the VM's firewall by
 * WindowsVm.reset) and its own folder under C:\neo\<lane>\run.
 */
export class RemoteTcp {
  static PORTS = [47600, 47699]
  // A random start: a port a previous run's instance just closed may still be in TIME_WAIT.
  static next = Math.floor(Math.random() * 100)

  /** @param {WindowsVm} vm */
  constructor(vm) {
    this.vm = vm
    this.port = RemoteTcp.PORTS[0] + (RemoteTcp.next++ % (RemoteTcp.PORTS[1] - RemoteTcp.PORTS[0] + 1))
    this.queue = []
    this.tails = []
    this.shots = new Map()
    this.socket = null
  }

  recordPath(label) {
    this.label = `${label}-${RUN}`
    this.outDir = `${this.vm.runDir}\\${this.label}`
    return `${this.vm.runDir}\\${this.label}.wav`
  }

  start(env, { onLine, onExit, onStderr }) {
    this.onExit = onExit
    this.onStderr = onStderr
    const vars = { ...env, NEO_TEST_CONTROL: `tcp:0.0.0.0:${this.port}` }
    const sets = Object.entries(vars).map(([k, v]) => `$env:${k}='${String(v).replace(/'/g, "''")}'`).join('; ')
    // cmd /c waits for the GUI app, so run-interactive's exitcode.txt is the app's.
    const command = `${sets}; & cmd.exe /c '"${this.vm.app}"'`
    // NEO_TEST_LIMITED=1: not elevated (toasts need it; run-interactive is elevated by default).
    this.started = this.vm.runInteractive(command, this.outDir, { limited: env.NEO_TEST_LIMITED === '1' })
      .then(() => this.connect(onLine))
      .catch((e) => {
        onStderr([`launch failed: ${e.message}`])
        this.done({ code: null, signal: `not started (${e.message})` })
      })
  }

  /** Connect to the app's control port, retrying while it starts (up to 60 s). */
  async connect(onLine) {
    this.onLine = onLine
    const deadline = Date.now() + 60000
    while (Date.now() < deadline && !this.finished) {
      const { socket } = await this.dial()
      if (socket) {
        this.attach(socket)
        for (const l of this.queue) this.send(l)
        this.queue = []
        this.watch()
        return
      }
      await sleep(500)
    }
    if (!this.finished) {
      this.onStderr([`no answer on ${this.vm.ip}:${this.port}`])
      await this.closed()
    }
  }

  /** One connect to the control port: { socket } or { error } (its code: ECONNREFUSED once the app has gone). */
  dial(timeout = 5000) {
    return new Promise((resolve) => {
      const c = net.connect(this.port, this.vm.ip)
      const timer = setTimeout(() => {
        c.destroy()
        resolve({ error: 'ETIMEDOUT' })
      }, timeout)
      c.once('connect', () => {
        clearTimeout(timer)
        resolve({ socket: c })
      })
      c.once('error', (e) => {
        clearTimeout(timer)
        resolve({ error: e.code ?? e.message })
      })
    })
  }

  /**
   * Take a connected socket. The app replays every line it said so far to a
   * new client (TestModeIO): the first `history` lines of it were seen on an
   * earlier connection and are skipped, so marks into app.lines stay right.
   * Only "record-tail" and "health" answers are not history (they go to the
   * asker only). A ping's "health" answer is consumed here.
   */
  attach(s) {
    this.socket = s
    this.history ??= 0
    this.pingsOut = 0
    this.pingAt = 0
    this.lastRx = Date.now()
    // Data events on this socket (a command written after the last one may be lost with it).
    this.rx = 0
    let skip = this.history
    s.setNoDelay(true)
    // The OS probes a quiet peer too (after 1 s idle), on top of the ping.
    s.setKeepAlive(true, 1000)
    let buf = ''
    s.on('data', (d) => {
      if (s !== this.socket) return
      this.lastRx = Date.now()
      this.rx = (this.rx ?? 0) + 1
      this.pingAt = 0
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (line.startsWith('neotest record-tail ')) this.tails.shift()?.resolve(line)
        else if (line.startsWith('neotest health ')) {
          if (this.pingsOut > 0) this.pingsOut--
          else this.onLine(line)
        } else if (skip > 0) skip--
        else {
          this.history++
          if (line === 'neotest quit') this.quitting = true
          this.onLine(line)
        }
      }
    })
    s.on('error', () => undefined)
    s.on('close', () => {
      if (s === this.socket) this.lost('the connection closed')
    })
  }

  /** How quiet the line may go before a "health" ping, and how long the ping's answer may take (ms). */
  idleMs = 2000
  pingMs = 3000

  /** The ping: a connection quiet for idleMs gets "health"; no answer within pingMs is a dead connection. */
  watch() {
    if (this.watchTimer) return
    this.watchTimer = setInterval(() => {
      if (this.finished) return this.stopWatch()
      if (!this.socket || this.reconnecting) return
      const now = Date.now()
      if (this.pingAt && now - this.pingAt > this.pingMs) {
        this.lost(`no answer to a ping for ${now - this.pingAt} ms`)
      } else if (!this.pingAt && now - this.lastRx > this.idleMs) {
        this.pingAt = now
        this.pingsOut++
        this.socket.write('health\n')
      }
    }, Math.max(50, Math.min(this.idleMs, this.pingMs) / 4))
    this.watchTimer.unref?.()
  }

  stopWatch() {
    clearInterval(this.watchTimer)
    this.watchTimer = null
  }

  /**
   * The control connection closed or went dead (once the host-VM link
   * once died silently both ways while the app went on). Refused: the app's
   * listener is gone, so the app quit (its exit code, as before). Otherwise
   * a new connection takes over: the history replay resyncs, and what was
   * written since the last line received is sent again (but for the words
   * that would act twice). Logged as "control: reconnected after …".
   */
  async lost(reason) {
    if (this.finished || this.closing || this.reconnecting) return
    // Killed, or the app said it quits: an exit, not a dead link (Windows' firewall drops a SYN to a
    // closed port rather than refusing it, so a refusal cannot be counted on).
    if (this.noReconnect || this.quitting) return this.closed()
    this.reconnecting = true
    const t0 = Date.now()
    const old = this.socket
    const since = this.rx ?? 0
    this.socket = null
    old?.removeAllListeners('close')
    old?.destroy()
    let error = ''
    for (let i = 0; i < 4 && !this.finished; i++) {
      const r = await this.dial()
      if (r.socket) {
        // Written after the last line received: what the dead connection may have swallowed.
        const again = (this.sent ?? []).filter((c) => c.socket === old && c.rx === since && !c.line.startsWith('record-tail'))
        // Every record-tail still waiting is asked again (its answer went to the old connection only), in order.
        const resend = [...again.filter((c) => !NO_RESEND.has(c.line.split(' ')[0])), ...this.tails.map((t) => ({ line: t.line }))]
        const skipped = again.filter((c) => NO_RESEND.has(c.line.split(' ')[0])).length
        this.sent = []
        this.attach(r.socket)
        this.reconnects = (this.reconnects ?? 0) + 1
        for (const c of resend) this.send(c.line)
        // Written meanwhile; a record-tail among them was asked above with the waiting ones.
        for (const l of this.queue) if (!l.startsWith('record-tail')) this.send(l)
        this.queue = []
        this.reconnecting = false
        console.log(`      [${this.label}] control: reconnected after ${reason} (${Date.now() - t0} ms; ${resend.length} command(s) sent again` +
          `${skipped ? `, ${skipped} not (they would act twice)` : ''}${resend.length ? `: ${resend.map((c) => c.line.split(' ')[0]).join(' ')}` : ''})`)
        return
      }
      error = r.error
      if (r.error === 'ECONNREFUSED') break
      await sleep(500)
    }
    this.reconnecting = false
    if (error !== 'ECONNREFUSED') console.log(`      [${this.label}] control: lost (${reason}) and no new connection (${error})`)
    await this.closed()
  }

  /** Write a command on the current socket, remembered for a resend after a reconnect. */
  send(line) {
    this.sent ??= []
    const now = Date.now()
    // rx: how much had come in by then (a command written after the last data received may be lost).
    this.sent.push({ line, at: now, socket: this.socket, rx: this.rx })
    // Only what a dead connection could have swallowed is kept.
    while (this.sent.length && this.sent[0].at < now - 60000) this.sent.shift()
    this.socket.write(`${line}\n`)
  }

  /** The connection closed: the app quit (or died). Its exit code and stderr from run-interactive's folder. */
  async closed() {
    if (this.closing) return
    this.closing = true
    let exit = { code: null, signal: 'connection closed (no exit code)' }
    for (let i = 0; i < 30; i++) {
      const out = await this.vm.ps(`$d='${this.outDir}'; if (Test-Path \"$d\\exitcode.txt\") { 'exit=' + (Get-Content \"$d\\exitcode.txt\" | Select-Object -First 1) } else { 'running' }; ` +
        `if (Test-Path \"$d\\stderr.txt\") { Get-Content \"$d\\stderr.txt\" -Tail 40 }; exit 0`).catch(() => '')
      const m = out.match(/^exit=(-?\d+)/m)
      if (m) {
        this.onStderr(out.split(/\r?\n/).slice(1).filter(Boolean))
        exit = { code: Number(m[1]), signal: null }
        break
      }
      await sleep(500)
    }
    this.done(exit)
  }

  done(exit) {
    if (this.finished) return
    this.finished = true
    this.stopWatch()
    for (const t of this.tails.splice(0)) t.resolve(null)
    this.onExit(exit)
  }

  write(line) {
    if (this.socket) this.send(line)
    else this.queue.push(line)
  }

  kill() {
    this.noReconnect = true
    const app = this.vm.app.replace(/'/g, "''")
    const pid = this.pid
    this.vm.ps(pid ? `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue; exit 0`
      : `Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${app}' } | Stop-Process -Force; exit 0`).catch(() => undefined)
    this.socket?.destroy()
  }

  /** The last `seconds` of the recording, asked of the app ("record-tail"). */
  async tail(_record, seconds) {
    if (!this.socket && !this.reconnecting) return { error: 'not connected' }
    const waiter = {}
    const line = await Promise.race([
      new Promise((resolve) => {
        waiter.resolve = resolve
        // s16: 16-bit samples, half of float32's bytes (an app without it answers float32, without format=).
        waiter.line = `record-tail ${seconds} s16`
        this.tails.push(waiter)
        this.write(waiter.line)
      }),
      // Room for a reconnect (idleMs + pingMs) and the resend.
      sleep(15000).then(() => null),
    ])
    if (!line) {
      this.tails = this.tails.filter((t) => t !== waiter)
      return { error: 'no record-tail answer' }
    }
    return RemoteTcp.parseTail(line)
  }

  /** A "neotest record-tail" answer: { rate, samples } (float32le, or format=s16) or { error }. */
  static parseTail(line) {
    const kv = Object.fromEntries(line.split(' ').slice(2).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]))
    if (kv.error) return { error: kv.error.replace(/_/g, ' ') }
    const b = Buffer.from(kv.data, 'base64')
    if (kv.format === 's16') {
      const x = new Float32Array(b.length / 2)
      for (let i = 0; i < x.length; i++) x[i] = b.readInt16LE(i * 2) / 32768
      return { rate: Number(kv.rate), samples: x }
    }
    const x = new Float32Array(b.length / 4)
    for (let i = 0; i < x.length; i++) x[i] = b.readFloatLE(i * 4)
    return { rate: Number(kv.rate), samples: x }
  }

  /** "shot <path>" in the VM (PrintWindow of the app's window), then scp to `out`. */
  async screenshot(app, out) {
    const remote = `${this.vm.runDir}\\shots\\${this.label}-${basename(out)}`
    const mark = app.lines.length
    app.send(`shot ${remote}`)
    const ok = await app.waitFor('shot', (e) => e.path === remote, 20000, mark)
    if (!ok) return null
    return this.vm.fetch(remote, out)
  }

  /** Dialogs are inside the main window on Windows: the window itself. */
  async windowShot(app, _id, out) {
    return this.screenshot(app, out)
  }

  /** Copy a local file into the VM for the app (its path there). */
  async putFile(local) {
    return this.vm.put(local, `${this.vm.runDir}\\${basename(local)}`)
  }

  /** Where a screenshot the app writes itself goes in the VM (fetch it with this.vm.fetch). */
  remotePath(file) {
    return `${this.vm.runDir}\\shots\\${file}`
  }

  /**
   * After a failed step (runNativeSuite's diagnose): this instance's stdout
   * (every line it said, record-tail answers aside: compare it with what the
   * suite received), its stderr (its Log lines), the tail of the VM's
   * %TEMP%\\mumble-neo.log, and any dump its watchdog took, into
   * `dir`. The file names fetched.
   */
  async collect(app, dir) {
    const got = []
    const d = this.outDir.replace(/'/g, "''")
    const save = async (name, script) => {
      const out = await this.vm.ps(`${script}; exit 0`, { timeout: 60000 }).catch((e) => `(not fetched: ${e.message})\n`)
      writeFileSync(join(dir, name), out)
      got.push(name)
      return out
    }
    const stdout = await save(`${app.label}-stdout.txt`, `Get-Content -LiteralPath '${d}\\stdout.txt' -ErrorAction SilentlyContinue`)
    await save(`${app.label}-stderr.txt`, `Get-Content -LiteralPath '${d}\\stderr.txt' -ErrorAction SilentlyContinue`)
    await save(`${app.label}-mumble-neo.log`, `Get-Content -LiteralPath (Join-Path $env:TEMP 'mumble-neo.log') -Tail 3000 -ErrorAction SilentlyContinue`)
    // The watchdog's dump, from what the suite heard or from stdout (the suite may not have heard it).
    const dumps = new Set([...app.lines.filter((e) => e.word === 'stall' && e.dump).map((e) => e.dump),
      ...[...stdout.matchAll(/^neotest stall .*\bdump=(\S+)/gm)].map((m) => m[1])])
    for (const dump of dumps) {
      if (dump === '-') continue
      const file = await this.vm.fetch(dump, join(dir, `${app.label}-${basename(dump.replace(/\\/g, '/'))}`))
      if (file) got.push(basename(file))
    }
    return got
  }
}

/**
 * The Linux VM's ssh helpers (linux/vm/lib.sh, ssh.sh, run-session.sh), for
 * the LinuxVm transport. The lane's folder is ~/neo/<lane>, the run folder
 * ~/neo/<lane>/run. Which app runs is `kind` (LINUX_E2E_APP):
 *
 *   dev       the Debug build `make linux-e2e` makes in the lane (default)
 *   flatpak   the installed Flatpak, `flatpak run --env=… org.thenets.MumbleNeo`,
 *             with the run folder shared into its sandbox (recording, shots)
 *   appimage  ~/neo/<lane>/packages/MumbleNeo.AppImage (make linux-e2e-package
 *             copies it there)
 */
export class LinuxVmHost {
  static APP_ID = 'org.thenets.MumbleNeo'

  constructor({ lane = process.env.LINUX_LANE || 'e2e', app, kind = process.env.LINUX_E2E_APP || 'dev' } = {}) {
    if (!['dev', 'flatpak', 'appimage'].includes(kind)) throw new Error(`LINUX_E2E_APP must be dev, flatpak or appimage (not ${kind})`)
    this.kind = kind
    this.lane = lane
    this.dir = join(ROOT, 'linux/vm')
    const lib = `. "${join(this.dir, 'lib.sh')}"`
    this.ip = execFileSync('bash', ['-c', `${lib}; linuxvm_ip`]).toString().trim()
    this.user = execFileSync('bash', ['-c', `${lib}; echo "$NEO_LINUXVM_USER"`]).toString().trim()
    this.key = execFileSync('bash', ['-c', `${lib}; echo "$NEO_LINUXVM_KEY"`]).toString().trim()
    this.ssh = ['-i', this.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10']
    this.home = `/home/${this.user}`
    this.base = `${this.home}/neo/${lane}`
    this.app = app || process.env.LINUX_APP || {
      dev: `${this.base}/linux/src/Neo.Linux.App/bin/Debug/net9.0/MumbleNeo`,
      flatpak: LinuxVmHost.APP_ID,
      appimage: `${this.base}/packages/MumbleNeo.AppImage`,
    }[kind]
    this.runDir = `${this.base}/run`
    this.launcher = `${this.runDir}/launch.sh`
  }

  /** Whether the app is there: the executable, or the installed Flatpak. */
  async present() {
    const test = this.kind === 'flatpak' ? `flatpak info --user ${this.app} >/dev/null 2>&1` : `[ -x '${this.app}' ]`
    return (await this.sh(`${test} && echo yes || echo no`)).includes('yes')
  }

  /**
   * The command line and the environment that start the app with `vars`:
   * the Flatpak takes them as --env (its sandbox does not inherit the unit's),
   * with the run folder shared in at the same path.
   */
  launch(vars) {
    if (this.kind !== 'flatpak') return { argv: [this.app], env: vars }
    return {
      argv: ['flatpak', 'run', `--filesystem=${this.runDir}`, ...Object.entries(vars).map(([k, v]) => `--env=${k}=${v}`), this.app],
      env: {},
    }
  }

  /** bash in the VM (linux/vm/ssh.sh): stdout, or throws with stderr. */
  sh(script, { timeout = 60000 } = {}) {
    return new Promise((resolve, reject) => {
      execFile(join(this.dir, 'ssh.sh'), [script], { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message.split('\n')[0]}: ${stderr.toString().trim().slice(-400)}`))
        else resolve(stdout.toString())
      })
    })
  }

  /** run-session.sh -d: the command runs in neo's GNOME session, as a transient user unit; output to `log`. */
  runSession(unit, argv, { env = {}, log, cwd } = {}) {
    const opts = ['-d', '-u', unit, '-l', log, ...(cwd ? ['-C', cwd] : [])]
    for (const [k, v] of Object.entries(env)) opts.push('-e', `${k}=${v}`)
    return new Promise((resolve, reject) => {
      execFile(join(this.dir, 'run-session.sh'), [...opts, '--', ...argv], { timeout: 90000 },
        (err, stdout, stderr) => (err ? reject(new Error(`run-session: ${stderr.toString().trim() || err.message}`)) : resolve(stdout.toString().trim())))
    })
  }

  /** Stop a unit run-session started (and forget it). */
  stopUnit(unit) {
    return new Promise((resolve) => execFile(join(this.dir, 'run-session.sh'), ['--stop', unit], { timeout: 30000 }, () => resolve()))
  }

  /** scp a file out of the VM into `local` (null when it failed). */
  fetch(remote, local) {
    return new Promise((resolve) => {
      execFile('scp', ['-q', ...this.ssh, `${this.user}@${this.ip}:${remote}`, local], { timeout: 60000 },
        (err) => resolve(err ? null : local))
    })
  }

  /** scp a file into the VM. */
  put(local, remote) {
    return new Promise((resolve, reject) => {
      execFile('scp', ['-q', ...this.ssh, local, `${this.user}@${this.ip}:${remote}`], { timeout: 60000 },
        (err, _o, stderr) => (err ? reject(new Error(`scp: ${stderr}`)) : resolve(remote)))
    })
  }

  /** Stop the lane's app instances (their units, and any stray process of the lane's executable). */
  async stopAll() {
    const q = (s) => `'${s.replace(/'/g, "'\\''")}'`
    await this.sh(`for u in $(systemctl --user list-units --all --plain --no-legend 'neo-e2e-${this.lane}-*' | awk '{print $1}'); do ` +
      'systemctl --user stop "$u"; systemctl --user reset-failed "$u"; done 2>/dev/null; ' +
      (this.kind === 'flatpak' ? `flatpak kill ${q(this.app)} 2>/dev/null; ` : `pkill -f ${q(`^${this.app}`)} 2>/dev/null; `) +
      'sleep 0.5; true')
  }

  /**
   * Stop the lane's app instances (left over from a run that died), empty
   * its run folder, open the control ports in the VM's firewall (firewalld's
   * public zone drops unknown inbound TCP; runtime only), and for the dev
   * build install a desktop entry for the app id: gnome-shell shows
   * notifications only from an app with one, and the portal's host registry
   * refuses an id without one (a package installs its own).
   */
  async reset() {
    await this.stopAll()
    const q = (s) => `'${s.replace(/'/g, "'\\''")}'`
    await this.sh(`mkdir -p ${q(this.runDir)} && find ${q(this.runDir)} -mindepth 1 -delete; mkdir -p ${q(`${this.runDir}/shots`)}; ` +
      `printf '%s\\n' '#!/bin/bash' 'f="$1"; shift; rm -f "$f"; "$@"; s=$?; echo "$s" > "$f"; exit "$s"' > ${q(this.launcher)}; ` +
      `if command -v firewall-cmd >/dev/null && ! sudo -n firewall-cmd --query-port=${LinuxVm.PORTS[0]}-${LinuxVm.PORTS[1]}/tcp >/dev/null 2>&1; then ` +
      `sudo -n firewall-cmd --add-port=${LinuxVm.PORTS[0]}-${LinuxVm.PORTS[1]}/tcp >/dev/null; fi; ` +
      (this.kind === 'dev'
        ? `mkdir -p ~/.local/share/applications && sed 's|^Exec=.*|Exec=${this.app}|' ${q(`${this.base}/linux/packaging/${LinuxVmHost.APP_ID}.desktop`)} ` +
          `> ~/.local/share/applications/${LinuxVmHost.APP_ID}.desktop 2>/dev/null; `
        : '') +
      LinuxVmHost.preApproveShortcuts() +
      'true')
  }

  /**
   * Pre-approve the app's global push-to-talk key (Linux's globalKey, F14,
   * whose keysym on the evdev keymap is XF86Launch5; step 7's key paths)
   * as GNOME 48's "Add Keyboard Shortcuts" dialog would store it
   * (org.gnome.settings-daemon.global-shortcuts in dconf), so the portal's
   * BindShortcuts asks nothing (docs/linux.md, "Global shortcuts without the
   * dialog"; PortalVmTests.PreApprove).
   */
  static preApproveShortcuts(id = LinuxVmHost.APP_ID) {
    const list = '/org/gnome/settings-daemon/global-shortcuts/applications'
    return 'export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"; ' +
      `a=$(dconf read ${list}); case "$a" in *"'${id}'"*) ;; ""|"@as []") dconf write ${list} "['${id}']" ;; ` +
      `*) dconf write ${list} "\${a%]}, '${id}']" ;; esac; ` +
      `dconf write /org/gnome/settings-daemon/global-shortcuts/${id}/shortcuts ` +
      `"[('ptt', {'shortcuts': <['XF86Launch5']>, 'description': <'Push to talk'>})]"; `
  }
}

/**
 * The app in the Linux VM, driven over TCP from the host: RemoteTcp's
 * connection, record-tail and shots, launched in the VM's GNOME session
 * through linux/vm/run-session.sh (a transient systemd user unit, so it has
 * the session's Wayland display and D-Bus) with NEO_TEST_CONTROL=tcp:0.0.0.0:<port>.
 * Each instance gets its own control port (47700..47799) and its own files
 * under ~/neo/<lane>/run: <label>.wav, <label>.log (its stdout and stderr),
 * <label>.exit (its exit code).
 */
export class LinuxVm extends RemoteTcp {
  static PORTS = [47700, 47799]

  /** @param {LinuxVmHost} vm */
  constructor(vm) {
    super(vm)
    this.port = LinuxVm.PORTS[0] + (RemoteTcp.next++ % (LinuxVm.PORTS[1] - LinuxVm.PORTS[0] + 1))
  }

  recordPath(label) {
    this.label = `${label}-${RUN}`
    this.unit = `neo-e2e-${this.vm.lane}-${this.label}`.replace(/[^A-Za-z0-9._@-]/g, '-')
    this.logFile = `${this.vm.runDir}/${this.label}.log`
    this.exitFile = `${this.vm.runDir}/${this.label}.exit`
    return `${this.vm.runDir}/${this.label}.wav`
  }

  start(env, { onLine, onExit, onStderr }) {
    this.onExit = onExit
    this.onStderr = onStderr
    // LINUX_E2E_ENV="K=V,K=V": more environment for every app instance (diagnostics, GC stress).
    const extra = Object.fromEntries((process.env.LINUX_E2E_ENV ?? '').split(',').filter((kv) => kv.includes('=')).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]))
    const vars = { ...env, ...extra, NEO_TEST_CONTROL: `tcp:0.0.0.0:${this.port}` }
    const run = this.vm.launch(vars)
    // The exit code into <label>.exit once the app ends (the unit itself is
    // collected), through reset()'s launch.sh: systemd would expand a "$" in
    // the command line itself.
    const argv = ['/bin/bash', this.vm.launcher, this.exitFile, ...run.argv]
    this.started = this.vm.runSession(this.unit, argv, { env: run.env, log: this.logFile, cwd: this.vm.runDir })
      .then(() => this.connect(onLine))
      .catch((e) => {
        onStderr([`launch failed: ${e.message}`])
        this.done({ code: null, signal: `not started (${e.message})` })
      })
  }

  /** The connection closed: the app quit (or died). Its exit code and the log's last lines (not the neotest ones). */
  async closed() {
    if (this.closing) return
    this.closing = true
    let exit = { code: null, signal: 'connection closed (no exit code)' }
    for (let i = 0; i < 30; i++) {
      const out = await this.vm.sh(`f='${this.exitFile}'; if [ -s "$f" ]; then echo "exit=$(head -1 "$f")"; else echo running; fi; ` +
        `[ -f '${this.logFile}' ] && grep -v '^neotest ' '${this.logFile}' | tail -40; true`).catch(() => '')
      const m = out.match(/^exit=(-?\d+)/m)
      if (m) {
        this.onStderr(out.split('\n').slice(1).filter(Boolean))
        exit = { code: Number(m[1]), signal: null }
        break
      }
      await sleep(500)
    }
    this.done(exit)
  }

  kill() {
    this.noReconnect = true
    this.vm.stopUnit(this.unit)
    this.socket?.destroy()
  }

  /** "shot <path>" in the VM (the window drawn by GTK itself), then scp to `out`. */
  async screenshot(app, out) {
    const remote = this.remotePath(`${this.label}-${basename(out)}`)
    const mark = app.lines.length
    app.send(`shot ${remote}`)
    const ok = await app.waitFor('shot', (e) => e.path === remote, 20000, mark)
    if (!ok) return null
    return this.vm.fetch(remote, out)
  }

  async putFile(local) {
    return this.vm.put(local, `${this.vm.runDir}/${basename(local)}`)
  }

  remotePath(file) {
    return `${this.vm.runDir}/shots/${file}`
  }
}

/**
 * Step 7's key paths, for an app with a key router and a global key source:
 * in push to talk, the in-window push-to-talk key (Space, typed into the
 * router as the main window would) is ignored while a text box has focus
 * and holds the input otherwise; a global key (F13; caps.globalKey) pressed for real
 * reaches push to talk through the global key source, and the web client
 * hears the app only while it is held. Windows: SendInput in the VM's
 * desktop, the WH_KEYBOARD_LL hook. Linux: Mutter's RemoteDesktop keyboard,
 * the GlobalShortcuts portal, whose binding the desktop answers in the
 * background (the suite pre-approves F14 for the app id, LinuxVmHost.reset: F13
 * types XF86Tools there, which GNOME keeps for opening Settings):
 * an app that says what was bound ("hotkeys bound=") is waited on for it.
 */
async function keyPaths(ctx, vc, dave, src, silentAtDave) {
  const { h, args } = ctx
  vc.send('key down Space typing')
  const typed = await vc.next('key', (e) => e.code === 'Space', 5000)
  h.check('the push-to-talk key is left to a focused text box', typed?.used === '0', typed?.line ?? 'no answer')
  vc.send('key down Space')
  h.check('the in-window push-to-talk key (Space) holds the input', !!(await vc.next('keys', (e) => e.ptt === '1', 5000)))
  vc.send('key up Space')
  h.check('releasing Space lets go', !!(await vc.next('keys', (e) => e.ptt === '0', 5000)))

  const mark = vc.lines.length
  const key = ctx.caps.globalKey ?? 'F13'
  vc.send(`globalkey ${key}`)
  const plan = await vc.next('hotkeys', (e) => e.plan?.split(',').includes('ptt'), 5000)
  h.check(`the global push-to-talk key (${key}) is watched by the global key source`, plan?.hook === '1' && plan?.errors === '-', plan?.line ?? 'no plan')
  if (plan && 'bound' in plan) {
    const bound = await vc.waitFor('hotkeys', (e) => (e.bound ?? '').split(',').some((b) => b.startsWith('ptt:')), 20000, mark)
    const last = vc.lines.filter((e) => e.word === 'hotkeys').slice(-1)[0]
    h.check('the desktop bound the global push-to-talk key (the GlobalShortcuts portal)', !!bound && bound.errors === '-', bound?.line ?? last?.line ?? 'no answer')
  }
  // The desktop's grab can land a moment after the bind is answered (GNOME:
  // the portal replies, then the shell grabs): a press that went nowhere is
  // let go and pressed again, up to three times, as the VM tests do.
  let held = null
  let sent = null
  for (let attempt = 0; attempt < 3 && !held; attempt++) {
    if (attempt > 0) {
      vc.send(`sendkey up ${key}`)
      await sleep(1000)
    }
    const press = vc.lines.length
    vc.send(`sendkey down ${key}`)
    held = await vc.waitFor('keys', (e) => e.ptt === '1', 4000, press)
    sent = vc.lines.slice(press).find((e) => e.word === 'sendkey' || e.word === 'error')
  }
  h.check(`a real ${key} press holds push to talk through the global key source`, !!held, held ? '' : (sent?.line ?? 'no sendkey answer'))
  const hookHeard = await h.hearPeer(dave, src, args.settle)
  if (!h.check(`global key held: ${dave.name} hears the app`, hookHeard.heard, `ratio ${hookHeard.ratio.toFixed(1)}`)) await explain(dave, vc)
  await vc.screenshot('voice-global-key-down')
  vc.send(`sendkey up ${key}`)
  h.check(`releasing ${key} lets go`, !!(await vc.next('keys', (e) => e.ptt === '0', 5000)))
  const quiet = await silentAtDave()
  h.check(`global key released: ${dave.name} hears nothing`, quiet.silent, `peak rms ${quiet.peakRms.toFixed(3)}`)
  vc.send('globalkey off')
  await vc.next('hotkeys', (e) => e.plan === '-', 5000)
}

/**
 * Step 7's desktop words, for an app with a tray and the device and
 * processing words (Linux): the tray icon's state follows mute and deafen,
 * its menu (served over dbusmenu) mutes the app, the device list and a
 * picked device keep the voice going, the processing toggles rebuild a
 * running engine, and the loopback test plays the app's own voice back.
 * Test mode runs on Neo.Audio's virtual device: real devices, hot-plug and
 * the WebRTC processing are the VM's unit tests (PulseAudio null sinks).
 */
async function voiceDesktop(ctx, vc, dave, src, userState) {
  const { h, args } = ctx
  const trayState = (state, ms = 8000) => vc.waitFor('tray', (e) => e.state === state, ms, vc.lines.length)

  vc.send('tray')
  const t0 = await vc.next('tray', () => true, 5000)
  h.check('the tray icon is registered (StatusNotifierItem) and idle', t0?.created === '1' && ['idle', 'talking'].includes(t0?.state), t0?.line ?? 'no answer')
  vc.send('tray-menu')
  const menu = await vc.next('tray-menu', () => true, 5000)
  const items = (menu?.items ?? '').split('|')
  // (Spaces come as underscores in neotest lines.)
  h.check('the tray menu offers Mute, Deafen, Show, Disconnect and Quit',
    ['Mute', 'Deafen', 'Show_Mumble_Neo', 'Disconnect', 'Quit_Mumble_Neo'].every((i) => items.includes(i)), menu?.line ?? 'no answer')
  const muted = trayState('muted')
  vc.send('tray-pick mute')
  h.check('the tray menu\'s Mute mutes the app (the icon says so)', !!(await muted))
  h.check(`${dave.name} shows the app self-muted from the tray`, await userState({ selfMute: true }))
  vc.send('tray-menu')
  const menu2 = await vc.next('tray-menu', () => true, 5000)
  h.check('the tray menu then reads Unmute', (menu2?.items ?? '').split('|').includes('Unmute'), menu2?.line ?? 'no answer')
  const live = () => vc.waitFor('tray', (e) => e.state === 'idle' || e.state === 'talking', 10000, vc.lines.length)
  const unmuted = live()
  vc.send('tray-pick mute')
  h.check('the tray menu unmutes again (the icon back to idle or talking)', !!(await unmuted))
  h.check(`${dave.name} shows the app unmuted`, await userState({ selfMute: false }))
  const deaf = trayState('deafened')
  vc.send('deaf on')
  h.check('deafened: the tray icon says so', !!(await deaf))
  const undeaf = live()
  vc.send('deaf off')
  h.check('undeafened: the tray icon is back', !!(await undeaf))
  h.check(`${dave.name} shows the app undeafened and unmuted`, await userState({ selfMute: false, selfDeaf: false }))

  vc.send('devices')
  const devs = await vc.next('devices', () => true, 5000)
  const input = vc.lines.filter((e) => e.word === 'device' && e.kind === 'input').slice(-1)[0]
  h.check('the device list has an input and an output', Number(devs?.inputs) >= 1 && Number(devs?.outputs) >= 1, devs?.line ?? 'no answer')
  if (input) {
    vc.send(`device input ${input.id}`)
    const picked = await vc.next('devices', () => true, 5000)
    h.check(`picking the input ${input.id} is kept`, picked?.input === input.id, picked?.line ?? 'no answer')
    const heard = await h.hearPeer(dave, src, args.settle)
    h.check(`on the picked input, ${dave.name} hears the app`, heard.heard, `ratio ${heard.ratio.toFixed(1)}`)
    vc.send('device input default')
    await vc.next('devices', (e) => e.input === 'default', 5000)
  }
  await deviceStorm(ctx, vc, dave, src)

  vc.send('processing ec=on ns=on agc=off')
  const on = await vc.next('audio-report', () => true, 5000)
  h.check('the processing toggles answer with a running engine', on?.running === '1' && on?.error === '-', on?.line ?? 'no answer')
  await sleep(1000)
  vc.send('audio-report')
  const after = await vc.next('audio-report', () => true, 5000)
  h.check('the engine runs after the processing change', after?.running === '1', after?.line ?? 'no answer')
  const stillHeard = await h.hearPeer(dave, src, args.settle)
  h.check(`with processing on, ${dave.name} still hears the app`, stillHeard.heard, `ratio ${stillHeard.ratio.toFixed(1)}`)
  vc.send('processing ec=off ns=off')
  await vc.next('audio-report', () => true, 5000)

  vc.send('loopback on')
  const lb = await vc.next('loopback', () => true, 5000)
  h.check('the loopback test starts', lb?.on === '1', lb?.line ?? 'no answer')
  const self = await vc.hears([TONE_HZ], args.settle)
  h.check('in the loopback test the app hears its own voice', self.heard, fmt(self, [TONE_HZ]))
  vc.send('loopback off')
  const lbOff = await vc.next('loopback', () => true, 5000)
  h.check('the loopback test stops', lbOff?.on === '0', lbOff?.line ?? 'no answer')
}

/**
 * Inputs and outputs switched many times during the call, a regression
 * guard for a teardown race (the Mac client crashed when the input changed
 * mid-call): each "device" word changes the settings, which rebuild the
 * running engine on the UI thread. Most switches go back to back without
 * waiting for the answer, the rest after short gaps. Then the app is still
 * up, the engine runs on the last choice with no error, and the voice flows
 * both ways. Test mode's devices are virtual (one, "virtual", or the
 * default); real devices switching under a live engine are the VM's unit
 * tests (DeviceSwitchStressTests, PulseAudio null sinks).
 */
async function deviceStorm(ctx, vc, dave, src) {
  const { h, args } = ctx
  const ids = (kind) => ['default', ...new Set(vc.lines.filter((e) => e.word === 'device' && e.kind === kind).map((e) => e.id))]
  const inputs = ids('input')
  const outputs = ids('output')
  if (!h.check('device storm: an input and an output to switch to besides the defaults', inputs.length >= 2 && outputs.length >= 2,
    `inputs ${inputs.join(',')} outputs ${outputs.join(',')}`)) return
  const gaps = [0, 0, 0, 0, 0, 10, 30, 80, 200]
  let input = 'default'
  let output = 'default'
  const started = Date.now()
  for (let i = 0; i < 40; i++) {
    const kind = i % 3 === 2 ? 'output' : 'input'
    const list = kind === 'input' ? inputs : outputs
    const next = list[(list.indexOf(kind === 'input' ? input : output) + 1) % list.length]
    if (kind === 'input') input = next
    else output = next
    const mark = vc.lines.length
    vc.send(`device ${kind} ${next}`)
    const gap = gaps[i % gaps.length]
    if (gap > 0) {
      await vc.waitFor('devices', (e) => e[kind] === next, 5000, mark)
      await sleep(gap)
    }
  }
  // Leave it on a chosen input and output, not the defaults.
  const final = vc.lines.length
  for (const [kind, id] of [['input', inputs[1]], ['output', outputs[1]]]) vc.send(`device ${kind} ${id}`)
  const last = await vc.waitFor('devices', (e) => e.input === inputs[1] && e.output === outputs[1], 10000, final)
  h.check(`device storm: 42 switches answered, the last choice kept (${Date.now() - started} ms)`, !!last && vc.exit === null,
    last?.line ?? `no answer${vc.exit ? `; the app exited: ${JSON.stringify(vc.exit)}` : ''}`)
  await sleep(1000)
  vc.send('audio-report')
  const rep = await vc.next('audio-report', () => true, 5000)
  h.check('device storm: the engine runs after it, with no error', rep?.running === '1' && rep?.error === '-', rep?.line ?? 'no answer')
  const heard = await h.hearPeer(dave, src, args.settle)
  h.check(`device storm: ${dave.name} still hears the app`, heard.heard, `ratio ${heard.ratio.toFixed(1)}`)
  const hears = await vc.hears(BOB, args.settle)
  h.check(`device storm: the app still hears ${dave.name}`, hears.heard, fmt(hears, BOB))
  const reset = vc.lines.length
  for (const kind of ['input', 'output']) vc.send(`device ${kind} default`)
  await vc.waitFor('devices', (e) => e.input === 'default' && e.output === 'default', 5000, reset)
}

// ── the app ─────────────────────────────────────────────────────────────────

/** One app instance in test mode, with its lines parsed into events. */
export class NativeApp {
  /** The longest an app may take to say its first line: run-interactive's 90 s plus RemoteTcp's 60 s of connects. */
  static LAUNCH_MS = 150000

  /**
   * @param {object} o
   * @param {string} o.name     the user name it joins with
   * @param {string} o.address  host:port of the server
   * @param {string} o.label    for logs, file names and checks
   * @param {string} [o.transport]  quic | relay: dial only that path
   * @param {object} [o.env]    more environment for the app
   * @param {string} o.shots    the screenshots folder
   * @param {number} [o.launchMs]  how long the app may take to say its first line (NativeApp.LAUNCH_MS)
   * @param {LocalProcess|RemoteTcp} via
   */
  constructor({ name, address, transport, label, env = {}, shots, launchMs = NativeApp.LAUNCH_MS }, via) {
    this.name = name
    this.label = label
    this.via = via
    this.shots = shots
    this.launchMs = launchMs
    this.record = via.recordPath(label)
    this.lines = []
    this.waiters = []
    this.exit = null
    this.stderr = []
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    // Up: the app said its first line (or exited). waitFor's windows count from then.
    this.up = false
    this.isUp = new Promise((resolve) => {
      this.resolveUp = () => {
        this.up = true
        resolve()
      }
    })
    const vars = {
      NEO_TEST_JOIN: address,
      NEO_TEST_NAME: name,
      NEO_TEST_TOFU: 'accept',
      NEO_TEST_TONE_HZ: String(TONE_HZ),
      NEO_TEST_RECORD: this.record,
      NEO_APPEARANCE: 'light',
      NEO_FRAME: '40,40,960,640',
      ...env,
    }
    if (transport) vars.NEO_TEST_TRANSPORT = transport
    via.start(vars, {
      onLine: (l) => this.onLine(l),
      onExit: (e) => {
        this.exit = e
        this.resolveUp()
        this.resolveExit(e)
      },
      onStderr: (lines) => this.stderr.push(...lines),
    })
  }

  onLine(line) {
    if (!line.startsWith('neotest ')) return
    const [, word, ...rest] = line.split(' ')
    const ev = { word, line, at: Date.now() }
    for (const kv of rest) {
      const j = kv.indexOf('=')
      if (j > 0) ev[kv.slice(0, j)] = kv.slice(j + 1)
    }
    if (word === 'started') this.via.pid = ev.pid
    // The UI-thread watchdog's lines (TestModeIO) always reach the log.
    if (process.env.E2E_VERBOSE || word === 'stall') console.log(`      [${this.label}] ${line}`)
    this.lines.push(ev)
    if (!this.up) this.resolveUp()
    this.waiters = this.waiters.filter((w) => {
      if (ev.word !== w.word || !w.pred(ev)) return true
      w.resolve(ev)
      return false
    })
  }

  /**
   * The first event `word` matching `pred` from index `from` on (or arriving
   * within `ms`), or null. The `ms` count from when the app is up (its first
   * line): launching it can take long (in the Windows VM, ssh, a scheduled
   * task, a cold start and the control port's retries, slower still under a
   * full gate's load), and must not eat the window of what it says first —
   * it once failed the TOFU check of a run whose app then connected
   * (windows/test/native-e2e.test.mjs). The launch has its own cap, launchMs.
   */
  waitFor(word, pred = () => true, ms = 30000, from = 0) {
    const seen = this.lines.slice(from).find((e) => e.word === word && pred(e))
    if (seen) return Promise.resolve(seen)
    return new Promise((resolve) => {
      const w = { word, pred, resolve }
      this.waiters.push(w)
      const expire = () => {
        if (!this.waiters.includes(w)) return
        this.waiters = this.waiters.filter((x) => x !== w)
        resolve(null)
      }
      if (this.up) {
        setTimeout(expire, ms)
        return
      }
      const cap = setTimeout(expire, this.launchMs)
      this.isUp.then(() => {
        clearTimeout(cap)
        setTimeout(expire, ms)
      })
    })
  }

  /** Wait for an event that arrives after now. */
  next(word, pred, ms) {
    return this.waitFor(word, pred, ms, this.lines.length)
  }

  send(cmd) {
    this.via.write(cmd)
  }

  get window() {
    return this.lines.find((e) => e.word === 'window')?.id
  }

  /**
   * "health": how its UI thread and audio threads are doing (TestModeIO
   * answers it off the UI thread, so it answers while that thread is stuck).
   * The line, or null.
   */
  async health(ms = 5000) {
    if (this.exit) return null
    const mark = this.lines.length
    this.send('health')
    return (await this.waitFor('health', () => true, ms, mark))?.line ?? null
  }

  /** Ask it to quit; kill it if it does not within `ms`. */
  async quit(ms = 15000) {
    if (this.exit) return this.exit
    this.send('quit')
    const r = await Promise.race([this.exited, sleep(ms).then(() => null)])
    if (r) return r
    this.via.kill()
    await Promise.race([this.exited, sleep(20000)])
    return { code: null, signal: 'SIGKILL (did not quit)' }
  }

  /** A screenshot of the app's main window into <dir>/<name>.png (default: the suite's folder). */
  async screenshot(name, dir = this.shots) {
    mkdirSync(dir, { recursive: true })
    return this.via.screenshot(this, join(dir, `${name}.png`)).catch(() => null)
  }

  /** A screenshot of one window by id (a Mac sheet; the main window on Windows). */
  async windowShot(id, name, dir = this.shots) {
    mkdirSync(dir, { recursive: true })
    return this.via.windowShot(this, id, join(dir, `${name}.png`)).catch(() => null)
  }

  /**
   * Goertzel over the last `seconds` of what the app recorded: per
   * frequency, the 90th percentile over 20 ms frames of the tone against
   * the spectrum around it (the fixtures are gated, so most frames of a
   * window may be gaps), and the window's RMS.
   */
  async heard(freqs, seconds = 4) {
    const t = await this.via.tail(this.record, seconds)
    if (t.error) return { error: t.error }
    return { rate: t.rate, rms: rms(t.samples), ...measure(t.samples, t.rate, freqs) }
  }

  /** Poll heard() until a frequency stands out (p90 >= 8 and audible), up to `ms`. */
  async hears(freqs, ms) {
    const deadline = Date.now() + ms
    let best = null
    while (Date.now() < deadline) {
      const r = await this.heard(freqs)
      if (!r.error) {
        const top = Math.max(...freqs.map((f) => r.ratios[f].p90))
        if (!best || top > best.top) best = { ...r, top }
        if (top >= 8 && r.rms > 0.002) return { ...r, top, heard: true }
      }
      await sleep(500)
    }
    return { ...(best ?? { top: 0, rms: 0 }), heard: false }
  }
}

// ── signal measures ────────────────────────────────────────────────────────

export function rms(x) {
  let s = 0
  for (const v of x) s += v * v
  return Math.sqrt(s / Math.max(1, x.length))
}

function goertzel(x, from, len, f, rate) {
  const w = (2 * Math.PI * f) / rate
  const c = 2 * Math.cos(w)
  let s1 = 0
  let s2 = 0
  for (let i = from; i < from + len; i++) {
    const s = x[i] + c * s1 - s2
    s2 = s1
    s1 = s
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2))
}

/** Per frequency: median and p90 over 20 ms frames of tone / median of ±100..200 Hz. */
export function measure(x, rate, freqs) {
  const len = Math.floor(rate * 0.02)
  const per = Object.fromEntries(freqs.map((f) => [f, []]))
  for (let from = 0; from + len <= x.length; from += len) {
    for (const f of freqs) {
      const ref = [-200, -150, -100, 100, 150, 200].map((d) => goertzel(x, from, len, f + d, rate)).sort((a, b) => a - b)
      per[f].push(goertzel(x, from, len, f, rate) / Math.max(1e-9, (ref[2] + ref[3]) / 2))
    }
  }
  const q = (v, p) => (v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] : 0)
  return { ratios: Object.fromEntries(freqs.map((f) => [f, { median: q(per[f], 0.5), p90: q(per[f], 0.9) }])) }
}

export const fmt = (r, freqs) => (r.error ? r.error : `${freqs.map((f) => `${f} Hz p90 ${r.ratios?.[f]?.p90?.toFixed(1)}x`).join(', ')}, rms ${r.rms?.toFixed(4)}`)

/** After a failed hearing check: what both sides say, for the log. */
export async function explain(peer, app) {
  const e2ee = await e2eeStats(peer).catch(() => null)
  const speakers = await peer.speakers().catch(() => null)
  console.log(`      ${peer.name} e2ee: ${JSON.stringify(e2ee)}`)
  console.log(`      ${peer.name} speakers: ${JSON.stringify(speakers)}`)
  console.log(`      ${app.label} last stats: ${app.lines.filter((e) => e.word === 'stats').slice(-2).map((e) => e.line).join(' | ')}`)
  console.log(`      ${app.label} stderr: ${app.stderr.slice(-5).join(' | ')}`)
}

/** Poll `fn` until it returns truthy (or `within` ms pass); the last value. */
export async function until(fn, within = 15000, every = 250) {
  const end = Date.now() + within
  let v
  while (Date.now() < end) {
    v = await fn().catch(() => undefined)
    if (v) return v
    await sleep(every)
  }
  return v
}

/** The app's voice as the web side measures it. */
const appVoice = (app) => ({ name: app.name, signature: [TONE_HZ], voice: 'mac' })

/** Silence of `freqs` in the app's recording (the last 2.5 s), polled up to `ms`. */
async function quietFor(app, freqs, ms) {
  const deadline = Date.now() + ms
  let r = null
  while (Date.now() < deadline) {
    r = await app.heard(freqs, 2.5)
    if (!r.error && (r.rms < 0.001 || Math.max(...freqs.map((f) => r.ratios[f].p90)) < 3)) return { ...r, silent: true }
    await sleep(500)
  }
  return { ...(r ?? {}), silent: false }
}

// ── the run ─────────────────────────────────────────────────────────────────

/**
 * What each platform's app can do beyond the Mac's words (its test mode's
 * platform part), so a step takes the extra checks where they exist:
 *
 *   drawnMenus     "menu", "menushot" and "press": the context menus and a
 *                  dialog's buttons as drawn (identity step)
 *   liveInfo       "serverinfo", "userinfo", the classic warning dialog and an
 *                  app that joins with a link code (identity step)
 *   whisperShots   "whisper-menu" and "shot-screen", "targets-editor" (step 3)
 *   volumeShot     "volume-popover" (step 3b)
 *   desktopChat    step 2b: real notifications from a second instance, the
 *                  badge, a desktop screenshot, a click on the notification
 *   realToastClick step 2b clicks the notification banner for real ("toast-click
 *                  real": a pointer click through the compositor, so the shell's
 *                  own activation path) as well as through its stand-in
 *   screenShots    "desktop-shot" beside the window's own shots where a popover
 *                  is drawn over it (step 3b): where the compositor really put it
 *   keyPaths       step 7's real key paths: the in-window key through the key
 *                  router, a real key event through the global hook or portal
 *                  (also needs the app to report "hotkeys")
 *   dialogSize     "dialog-size": the open dialog's height against its
 *                  content's and the window's (identity step, user info)
 *   voiceDesktop   step 7's desktop words: "tray", "tray-menu", "tray-pick",
 *                  "devices", "device", "processing", "audio-report", "loopback"
 *   globalKey      the key step 7 binds as the global push-to-talk key (default
 *                  F13; Linux F14: GNOME opens Settings on F13, which is XF86Tools)
 *   camera         step 8: the camera words (camera on|off|frames|stats,
 *                  cameras, ...) and a camera grid; the app sends test mode's
 *                  synthetic camera (NEO_TEST_CAMERA=synthetic)
 *
 * runNativeSuite's `caps` overrides these per run.
 */
export const PLATFORM_CAPS = {
  macos: { camera: true },
  // The iPhone app on the simulator: the Mac's words (NeoTestMode), and the
  // synthetic camera through its own VP9 encoder.
  ios: { camera: true },
  android: { camera: true },
  // camera: the app draws the grid and sends the synthetic camera.
  windows: { drawnMenus: true, liveInfo: true, whisperShots: true, volumeShot: true, desktopChat: true, keyPaths: true, camera: true },
  // keyPaths: Mutter's RemoteDesktop keyboard into the GlobalShortcuts portal.
  linux: { drawnMenus: true, liveInfo: true, whisperShots: true, volumeShot: true, desktopChat: true, realToastClick: true, screenShots: true, keyPaths: true, dialogSize: true, voiceDesktop: true, globalKey: 'F14', camera: true },
}

/**
 * Set up and run a platform's suite: the server's second channel (Side),
 * then `steps` in order with a shared ctx, then every app's clean quit and a
 * crash check, then the harness's verdict.
 *
 * @param {object} o
 * @param {import('./harness.mjs').Harness} o.h
 * @param {object} o.args          parseArgs() plus voices
 * @param {Function} o.transport   () => a new LocalProcess / RemoteTcp per app
 * @param {string} o.prefix        'macos' | 'windows' | 'linux' | 'ios' (screenshot folders .gate/logs/<prefix>-e2e, -lane3-N)
 * @param {string} o.name          user-name prefix of the apps ('mac' | 'win')
 * @param {string} o.title         the opening line
 * @param {Array<Function>} o.steps
 * @param {string} o.pass          the harness's pass line
 * @param {Function} [o.after]     cleanup once every app has quit (before the verdict exits)
 * @param {object} [o.caps]        PLATFORM_CAPS overrides for this run
 */
export async function runNativeSuite({ h, args, ctl, transport, prefix, name, title, steps, pass, after, caps = {} }) {
  const shots = join(ROOT, `.gate/logs/${prefix}-e2e`)
  const address = new URL(h.url).host
  const apps = []
  const ctx = {
    h,
    args,
    ctl,
    prefix,
    name,
    caps: { ...(PLATFORM_CAPS[prefix] ?? {}), ...caps },
    root: ROOT,
    shots,
    state: {},
    /** A new app instance: { name, label, transport?, env? }. */
    launch: (o) => {
      const a = new NativeApp({ address, shots, ...o }, transport())
      apps.push(a)
      return a
    },
    /** A folder for a Phase 3 lane's screenshots: .gate/logs/<prefix>-lane3-<n>. */
    laneShots: (n) => join(ROOT, `.gate/logs/${prefix}-lane3-${n}`),
  }
  console.log(title)

  // A second channel for the whisper and restart steps: the server's admin
  // command, on its data directory, while it is stopped.
  const dataDir = join(dirname(process.env.E2E_SERVER_CTL), 'data')
  ctl('kill')
  // The same binary run.sh started (NEO_SERVER_BIN, exported by it), never a hard-wired Go path.
  execFileSync(process.env.NEO_SERVER_BIN || join(ROOT, 'server/bin/mumble-neo'), ['admin', 'channel', 'Side', '-data-dir', dataDir], { stdio: 'ignore' })
  // start checks /healthz with a fresh connection. The Node probe can reuse a
  // socket from before the restart and mistake its close for a startup failure.
  ctl('start')

  try {
    for (const step of steps) {
      const before = h.failures.length
      try {
        await step(ctx)
      } finally {
        // E2E_DIAGNOSE=1: after every step (to try the diagnostics themselves).
        if (h.failures.length > before || process.env.E2E_DIAGNOSE === '1') await diagnose(ctx, apps, step.name || 'step')
      }
    }
  } finally {
    for (const a of apps) {
      if (a.exit) continue
      const r = await a.quit()
      h.check(`${a.label}: the app quits cleanly on "quit"`, r.code === 0, `exit ${r.code ?? r.signal}`)
    }
    for (const a of apps) {
      const errs = a.stderr.filter((l) => /panic|fatal|crash|unhandled/i.test(l))
      if (errs.length) h.check(`${a.label}: no crash on stderr`, false, errs.slice(0, 3).join(' | '))
    }
    await after?.()
  }
  const list = existsSync(shots) ? execFileSync('ls', [shots]).toString().trim().split('\n').join(', ') : 'none'
  console.log(`\n  screenshots in ${shots}: ${list}`)
  await h.finish(pass)
}

/**
 * After a step with failed checks: each app's "health" (or how it exited),
 * the watchdog's stall lines, what the suite received from it (with times),
 * and what its transport can fetch (RemoteTcp.collect: its stdout, stderr,
 * the app's log, a stall dump) into .gate/logs/<prefix>-e2e/diag/<step>/, so
 * a flaky failure explains itself.
 */
export async function diagnose(ctx, apps, stepName) {
  const dir = join(ctx.shots, 'diag', stepName)
  mkdirSync(dir, { recursive: true })
  console.log(`      diagnostics after ${stepName}'s failures: ${dir}`)
  for (const a of apps) {
    try {
      const health = a.exit ? `exited (${a.exit.code ?? a.exit.signal})` : ((await a.health()) ?? 'no health answer')
      console.log(`      [${a.label}] ${health}`)
      writeFileSync(join(dir, `${a.label}-received.txt`), a.lines.map((e) => `${new Date(e.at).toISOString()} ${e.line}`).join('\n') + '\n')
      const got = (await a.via.collect?.(a, dir)) ?? []
      if (got.length) console.log(`      [${a.label}] fetched ${got.join(', ')}`)
    } catch (e) {
      console.log(`      [${a.label}] diagnostics failed: ${e.message}`)
    }
  }
}

// ── step 1: QUIC ────────────────────────────────────────────────────────────

/**
 * 1. QUIC: a Chromium web client (the alice fixture: 440 + 1760 Hz) and the
 * app in the root channel. The web client hears the app's tone in the app's
 * session (tap.mjs); the app hears alice's tones in its recording (Goertzel)
 * and reports alice talking; the server relayed only ciphertext both ways
 * (e2ee-checks.mjs); a screenshot of the app with alice's talking ring.
 * Leaves ctx.state.app (the app) and ctx.state.alice (closed by the caller,
 * or by step 2 when it runs).
 */
export async function stepQuic(ctx) {
  const { h, args } = ctx
  console.log('\n  1. QUIC: the app and a web client in Root')
  const alice = await h.join({ name: `alice${RUN}`, voice: 'alice', beforeGoto: NO_DENOISE })
  const app = ctx.launch({ name: `${ctx.name}${RUN}`, label: 'quic' })
  ctx.state.app = app
  ctx.state.alice = alice
  const untrusted = await app.waitFor('untrusted', () => true, 30000)
  h.check('the app asks about the self-signed certificate (TOFU)', !!untrusted && untrusted.changed === '0', untrusted?.fingerprint ?? 'no question')
  const conn = await app.waitFor('connected', () => true, 45000)
  h.check('the app connects after trusting it', !!conn, conn ? `session ${conn.session}` : app.stderr.slice(-3).join(' | '))
  h.check('the app is on QUIC', conn?.transport === 'quic', `transport=${conn?.transport}`)
  const sees = await h.seesAll(alice, [app.name])
  h.check(`${alice.name} lists the app's user`, sees.ok)
  const appSession = Number(conn?.session ?? 0)
  const aliceUser = await app.waitFor('user', (e) => e.name === alice.name, 15000)
  h.check(`the app lists ${alice.name}`, !!aliceUser)

  const webHears = await h.hearPeer(alice, appVoice(app), args.settle)
  h.check(`${alice.name} hears the app's ${TONE_HZ} Hz tone in its session`, webHears.heard, `ratio ${webHears.ratio.toFixed(1)}, session ${webHears.session} (app ${appSession})`)
  const appHears = await app.hears(ALICE, args.settle)
  h.check(`the app hears ${alice.name} (Goertzel on its recording)`, appHears.heard, fmt(appHears, ALICE))
  const ring = await app.waitFor('talking', (e) => e.name === alice.name && e.on === '1', 10000)
  h.check(`the app shows ${alice.name} talking`, !!ring, ring ? `context ${ring.context}` : '')
  await sleep(300)
  const shot = await app.screenshot('live-join-quic')
  h.check('screenshot of the live join', !!shot, shot ?? 'screenshot failed')
  await checkServerSawCiphertext(h, alice, { name: app.name, signature: [TONE_HZ] }, appSession, { label: "the app's voice" })
  await checkServerSawCiphertext(h, alice, alice, await sessionOf(alice, alice.name), { label: `${alice.name}'s voice` })
}

/** Close step 1's web client (alice), if a step left it open. */
export async function closeAlice(ctx) {
  await ctx.state.alice?.close()
  ctx.state.alice = null
}

// ── step 2: chat (lane 3.1) ─────────────────────────────────────────────────

/**
 * 2. Chat, between the app and alice in Root (TestModeChat.swift): with the
 * window unfocused ("focus off"), alice's channel line arrives (and plays
 * the message cue), a line mentioning the app notifies, and a direct
 * message (from alice's member menu) arrives and notifies; the unread
 * counts and the badge follow; "focus on" reads the channel chat but not
 * the direct one. Then the app sends to the channel and directly, and alice
 * sees both; opening the direct conversation clears the badge.
 * Notifications are not posted in test mode, only reported.
 * Screenshots in .gate/logs/<prefix>-lane3-1/.
 */
export async function stepChat(ctx) {
  const { h } = ctx
  const alice = ctx.state.alice
  const app = ctx.state.app
  const dir = ctx.laneShots(1)
  console.log('\n  2. Chat: the channel, a mention, a direct message, unread counts and the badge')
  let mark = app.lines.length
  app.send('focus off')
  const away = await app.waitFor('focus', (e) => e.focused === '0', 5000, mark)
  h.check('the app takes "focus off" (away from the window)', !!away)

  const hello = `hello from the web ${RUN}`
  await h.say(alice, hello)
  const got = await app.waitFor('chat', (e) => e.scope === 'channel' && e.from === alice.name && e.text === underscored(hello), 15000, mark)
  h.check(`the app reports ${alice.name}'s channel message`, !!got, got?.line ?? '')
  const cue = await app.waitFor('sound', (e) => e.kind === 'message', 5000, mark)
  h.check('the app plays the message cue while away', !!cue)

  const mention = `are you there @${app.name}?`
  await h.say(alice, mention)
  const mentioned = await app.waitFor('notify', (e) => e.kind === 'mention' && e.from === alice.name, 15000, mark)
  h.check(`a line mentioning the app notifies (kind=mention)`, !!mentioned)

  await alice.page.locator('.members .member', { hasText: app.name }).first().click({ button: 'right' })
  await alice.page.locator('[data-context-menu] [role=menuitem]', { hasText: 'Send direct message' }).first().click()
  const secret = `just between us ${RUN}`
  await h.say(alice, secret)
  const dm = await app.waitFor('chat', (e) => e.scope === 'direct' && e.from === alice.name && e.text === underscored(secret), 15000, mark)
  h.check(`the app reports ${alice.name}'s direct message`, !!dm, dm?.line ?? '')
  const dmNote = await app.waitFor('notify', (e) => e.kind === 'direct' && e.from === alice.name, 5000, mark)
  h.check('the direct message notifies (kind=direct)', !!dmNote)
  const unread = await app.waitFor('unread', (e) => Number(e.room) >= 2 && Number(e.direct) >= 1, 5000, mark)
  h.check('the unread counts follow (channel and direct)', !!unread, unread?.line ?? '')
  const badge = await app.waitFor('badge', (e) => Number(e.count) >= 3, 5000, mark)
  h.check('the badge shows the unread count', !!badge, badge?.line ?? '')
  await sleep(300)
  await app.screenshot('chat-unread', dir)

  mark = app.lines.length
  app.send('focus on')
  const read = await app.waitFor('unread', (e) => e.room === '0' && e.direct === '1', 5000, mark)
  h.check('back in the window, the channel chat is read and the direct message still waits', !!read)

  const fromApp = `hello from the app ${RUN}`
  app.send(`say ${fromApp}`)
  const sent = await app.waitFor('sent', (e) => e.scope === 'channel' && e.text === underscored(fromApp), 10000, mark)
  h.check('the app sends to its channel', !!sent)
  const webGot = await alice.page
    .waitForFunction((m) => document.body.innerText.includes(m), fromApp, { timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  h.check(`${alice.name} receives the app's channel message`, webGot)

  const reply = `a direct reply ${RUN}`
  app.send(`dm ${alice.name} ${reply}`)
  const sentDm = await app.waitFor('sent', (e) => e.scope === 'direct' && e.text === underscored(reply), 10000, mark)
  h.check('the app sends a direct message', !!sentDm)
  const webDm = await alice.page
    .waitForFunction((m) => [...document.querySelectorAll('.conv-msg.is-direct')].some((el) => el.innerText.includes(m)), reply, { timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  h.check(`${alice.name} receives it as a direct message`, webDm)
  const cleared = await app.waitFor('badge', (e) => e.count === '0', 5000, mark)
  h.check('opening the direct conversation clears the badge', !!cleared)
  await sleep(300)
  const s2 = await app.screenshot('chat-direct', dir)
  h.check('screenshots of the chat', !!s2, s2 ?? 'screenshot failed')
  app.send('focus auto')
  await alice.page.locator('.conv-target__clear').first().click().catch(() => undefined)
}

/**
 * 2b. Chat on the Windows desktop (lane 3.1; Windows only, after step 1):
 * real toasts this time, from a second app instance started without
 * elevation (NEO_TEST_LIMITED: Windows App SDK notifications are not
 * supported in an elevated unpackaged process, and run-interactive is
 * elevated by default) with NEO_TEST_NOTIFY=post. Away from its window, a
 * mention and a direct message from alice post toasts, the taskbar takes
 * the badge, the cue plays; a desktop screenshot shows them; then a click on
 * the toast on screen ("toast-click", Windows' own activation path) opens
 * the direct conversation. Screenshots in .gate/logs/<prefix>-lane3-1/.
 */
export async function stepChatDesktop(ctx) {
  const { h } = ctx
  const alice = ctx.state.alice
  const via = ctx.state.app?.via
  const vm = via?.vm
  const dir = ctx.laneShots(1)
  console.log('\n  2b. Chat on the desktop: toasts, the taskbar badge, a click on a toast')
  if (!ctx.caps.desktopChat || !vm || !alice) {
    h.check('the desktop chat step runs after step 1 on a VM platform', false,
      !ctx.caps.desktopChat || !vm ? `not a platform with desktop chat (${ctx.prefix})` : 'no web client from step 1')
    return
  }
  const app = ctx.launch({ name: `${ctx.name}t${RUN}`, label: 'toast', env: { NEO_TEST_LIMITED: '1', NEO_TEST_NOTIFY: 'post', NEO_FRAME: '60,60,900,600' } })
  const conn = await app.waitFor('connected', () => true, 45000)
  h.check('a second, unelevated app instance connects', !!conn, conn ? `session ${conn.session}` : app.stderr.slice(-3).join(' | '))
  if (!conn) return
  await app.waitFor('user', (e) => e.name === alice.name, 15000)
  await h.seesAll(alice, [app.name])
  let mark = app.lines.length
  app.send('focus off')
  app.send('notify post')
  const mode = await app.waitFor('notify-mode', () => true, 5000, mark)
  h.check('it can post toasts (not elevated, notifications supported)', mode?.post === '1' && mode?.supported === '1',
    mode ? `post=${mode.post} supported=${mode.supported} elevated=${mode.elevated}` : 'no notify-mode line')

  // The direct message first: Windows shows queued toasts one at a time, and
  // the one on screen when "toast-click" runs is the one clicked.
  await alice.page.locator('.members .member', { hasText: app.name }).first().click({ button: 'right' })
  await alice.page.locator('[data-context-menu] [role=menuitem]', { hasText: 'Send direct message' }).first().click()
  const secret = `a toast for you ${RUN}`
  await h.say(alice, secret)
  const d = await app.waitFor('notify', (e) => e.kind === 'direct' && e.from === alice.name, 15000, mark)
  h.check('a direct message posts a toast', d?.posted === '1', d ? `posted=${d.posted}` : 'no notify line')
  const badge = await app.waitFor('badge', (e) => Number(e.count) >= 1, 5000, mark)
  h.check('the taskbar takes the unread badge', badge?.shown === '1', badge?.line ?? 'no badge line')
  const played = await app.waitFor('sound', (e) => e.kind === 'message', 5000, mark)
  h.check('the message cue plays (PlaySound)', played?.played === '1', played?.line ?? 'no sound line')

  // The toast slides in: let it settle, then the whole screen.
  await sleep(1500)
  const remote = via.remotePath(`desktop-toast-${RUN}.png`)
  app.send(`desktop-shot ${remote}`)
  const shot = await app.waitFor('desktop-shot', (e) => e.path === remote, 20000, mark)
  mkdirSync(dir, { recursive: true })
  const local = shot ? await vm.fetch(remote, join(dir, 'desktop-toast.png')) : null
  h.check('a desktop screenshot with the toast and the taskbar badge', !!local, local ?? 'desktop-shot failed')

  // caps.realToastClick: a pointer click on the banner through the compositor,
  // so the shell's own activation path; otherwise the platform's stand-in.
  const clickWord = ctx.caps.realToastClick ? 'toast-click real' : 'toast-click'
  mark = app.lines.length
  app.send(clickWord)
  const click = await app.waitFor('toast-click', () => true, 15000, mark)
  const opened = await app.waitFor('opened', () => true, 10000, mark)
  h.check(`clicking the toast on screen opens its conversation (${clickWord})`, click?.found === '1' && opened?.ok === '1' && /^direct:/.test(opened?.conversation ?? ''),
    `${click?.line ?? 'no toast-click'}; ${opened?.line ?? 'no opened line'}`)

  await alice.page.locator('.conv-target__clear').first().click().catch(() => undefined)
  const mention = `@${app.name} look at the desktop ${RUN}`
  await h.say(alice, mention)
  const m = await app.waitFor('notify', (e) => e.kind === 'mention' && e.from === alice.name, 15000, mark)
  h.check('a mention posts a toast', m?.posted === '1', m ? `posted=${m.posted}` : 'no notify line')
  if (ctx.caps.realToastClick) {
    // The direct conversation is open: a click on the mention's banner goes back to the channel.
    await sleep(1500)
    const rm = app.lines.length
    app.send('toast-click real')
    const c2 = await app.waitFor('toast-click', () => true, 15000, rm)
    const o2 = await app.waitFor('opened', () => true, 10000, rm)
    h.check('clicking the mention\'s banner opens the channel chat', c2?.found === '1' && o2?.ok === '1' && o2?.conversation === 'room',
      `${c2?.line ?? 'no toast-click'}; ${o2?.line ?? 'no opened line'}`)
    await sleep(300)
    await app.screenshot('chat-mention-opened', dir)
    // Back on the direct conversation, so the unread check below is about it.
    const back = app.lines.length
    app.send(`notify-open ${opened?.conversation ?? ''}`)
    await app.waitFor('opened', () => true, 5000, back)
  }
  app.send('focus on')
  const cleared = await app.waitFor('unread', (e) => e.direct === '0', 5000, mark)
  h.check('with the direct conversation open and the window focused, nothing direct is unread', !!cleared, cleared?.line ?? '')
  await sleep(300)
  await app.screenshot('chat-toast-opened', dir)
  await alice.page.locator('.conv-target__clear').first().click().catch(() => undefined)
  const r = await app.quit()
  h.check('toast: the app quits cleanly on "quit"', r.code === 0, `exit ${r.code ?? r.signal}`)
}

// ── step 3: whisper, shout, listening, local volume (lanes 2, 3.3) ──────────

/** Bob, the second web client (the bob fixture: 660 + 2640 Hz), in Root; joined once. */
export async function ensureBob(ctx) {
  if (ctx.state.bob) return ctx.state.bob
  const bob = await ctx.h.join({ name: `bob${RUN}`, voice: 'bob', beforeGoto: NO_DENOISE })
  ctx.state.bob = bob
  await ctx.state.app?.waitFor('user', (e) => e.name === bob.name, 15000)
  return bob
}

/**
 * 3. Whisper: with a second web client (bob) in Root, the app moves to Side:
 * bob no longer hears it; it whispers to bob (voice target 1 by
 * fingerprint): bob hears it again, from another channel.
 * (lane 3.3) Still in Side, the app shouts into Root (a channel voice
 * target): bob hears it; a held target key switches the target; the app
 * listens to Root and hears bob, local volume 0 silences him in its
 * recording, 100% brings him back. Leaves the app in Side.
 */
export async function stepWhisper(ctx) {
  const { h, args } = ctx
  const app = ctx.state.app
  console.log('\n  3. Whisper: the app in Side whispers to a web client in Root')
  const bob = await ensureBob(ctx)
  const bobHearsRoot = await h.hearPeer(bob, appVoice(app), args.settle)
  h.check(`${bob.name} hears the app in Root`, bobHearsRoot.heard, `ratio ${bobHearsRoot.ratio.toFixed(1)}`)
  let mark = app.lines.length
  app.send('channel Side')
  const moved = await app.waitFor('channel', (e) => e.name === 'Side', 10000, mark)
  h.check('the app moves to Side', !!moved)
  // The move as bob sees it, then a moment for what was in flight and in
  // bob's playout buffer to drain: silence is a claim over the window after.
  await bob.page
    .waitForFunction((n) => {
      const users = window.mumbleNeo?.getUsers() ?? []
      const m = users.find((u) => u.name === n)
      return m && m.channel !== 0
    }, app.name, { timeout: 10000 })
    .catch(() => undefined)
  await sleep(1500)
  const quiet = await h.waitForSilence(bob, { name: app.name, signature: [TONE_HZ] }, 4000)
  h.check(`${bob.name} no longer hears the app from another channel`, quiet.silent, `peak rms ${quiet.peakRms.toFixed(3)}`)
  app.send(`whisper ${bob.name}`)
  const target = await app.next('target', (e) => e.id === '1', 10000)
  h.check('the app sets voice target 1 to bob', !!target, target ? `sessions ${target.sessions}` : '')
  const whisper = await h.hearPeer(bob, appVoice(app), args.settle)
  if (!h.check(`${bob.name} hears the app's whisper from Side`, whisper.heard, `ratio ${whisper.ratio.toFixed(1)}`)) await explain(bob, app)
  await app.screenshot('whisper')
  if (ctx.caps.whisperShots) await windowsWhisperShots(ctx, app)
  app.send('whisper off')

  // lane 3.3: shout, listening, local volume. The app is in Side, bob in Root.
  console.log('\n  3b. Shout into Root from Side; listening to Root; local volume 0 silences bob')
  mark = app.lines.length
  app.send('shout Root')
  const shout = await app.waitFor('target', (e) => e.channel === '0', 10000, mark)
  h.check('the app latches a voice target for the Root channel (shout)', !!shout, shout ? `target ${shout.id}` : '')
  const heardShout = await h.hearPeer(bob, appVoice(app), args.settle)
  if (!h.check(`${bob.name} hears the app's shout into Root from Side`, heardShout.heard, `ratio ${heardShout.ratio.toFixed(1)}`)) await explain(bob, app)
  await app.screenshot('lane3-3-shout')
  app.send('shout off')
  // A voice-target key (AppModel.startWhisper, the API the hotkeys call).
  mark = app.lines.length
  app.send(`hold ${shout?.id ?? 2}`)
  const held = await app.waitFor('transmit', () => true, 5000, mark)
  h.check('holding the target key transmits to it', held?.target === String(shout?.id ?? 2), `target ${held?.target}`)
  mark = app.lines.length
  app.send('release')
  const released = await app.waitFor('transmit', () => true, 5000, mark)
  h.check('releasing it goes back to the channel', released?.target === '0', `target ${released?.target}`)

  const before = await quietFor(app, BOB, 8000)
  h.check(`from Side the app does not hear ${bob.name}`, before.silent, fmt(before, BOB))
  // E2E_CONTROL_DROP=1: the control connection dies here, where it once died for real (the driver must reconnect).
  if (process.env.E2E_CONTROL_DROP === '1') app.send('control-blackhole')
  mark = app.lines.length
  app.send('listen Root')
  const listening = await app.waitFor('listening', (e) => e.channels.split(',').includes('Root'), 10000, mark)
  h.check('the app listens to Root', !!listening)
  const heardListen = await app.hears(BOB, args.settle)
  h.check(`listening to Root, the app hears ${bob.name} (Goertzel on its recording)`, heardListen.heard, fmt(heardListen, BOB))
  const ctxTalk = await app.waitFor('talking', (e) => e.name === bob.name && e.on === '1', 5000, mark)
  if (ctxTalk) console.log(`      ${bob.name} talking, context ${ctxTalk.context}`)
  await sleep(300)
  await app.screenshot('lane3-3-listening')

  mark = app.lines.length
  app.send(`volume ${bob.name} 0`)
  const vol = await app.waitFor('volume', () => true, 5000, mark)
  h.check(`the app sets ${bob.name}'s local volume to 0`, vol?.volume === '0.00', vol?.line ?? 'no answer')
  const silenced = await quietFor(app, BOB, 10000)
  h.check(`local volume 0 silences ${bob.name} in the app's recording`, silenced.silent, fmt(silenced, BOB))
  if (ctx.caps.volumeShot) await windowsVolumeShot(ctx, app, bob)
  app.send(`volume ${bob.name} 1`)
  const back = await app.hears(BOB, args.settle)
  h.check(`back at 100% the app hears ${bob.name} again`, back.heard, fmt(back, BOB))
  mark = app.lines.length
  app.send('unlisten Root')
  const stopped = await app.waitFor('listening', (e) => e.channels === '-', 10000, mark)
  h.check('the app stops listening to Root', !!stopped)
}

/**
 * caps.whisperShots (Windows, Linux: TestMode.Whisper.cs): with target 1 latched, the title
 * bar's Whisper menu open and the voice targets editor, as screenshots
 * (nothing drives a WinUI window from outside; the Mac's are VoiceDemo's).
 */
async function windowsWhisperShots(ctx, app) {
  const { h } = ctx
  let mark = app.lines.length
  app.send('targets')
  const list = await app.waitFor('targets', () => true, 5000, mark)
  h.check('the app keeps the whisper as voice target 1', /(^|,)1:/.test(list?.list ?? ''), list?.list ?? 'no answer')
  mark = app.lines.length
  app.send('whisper-menu open')
  const menu = await app.waitFor('whisper-menu', () => true, 5000, mark)
  h.check('the title bar\'s Whisper menu opens', menu?.open === '1', menu?.line ?? 'no answer')
  await sleep(600)
  // The menu is a popup window of its own, so not in the window's PrintWindow
  // ("shot"): "shot-screen" copies the screen over the window instead.
  const remote = app.via.remotePath(`${app.via.label}-lane3-3-whisper-menu.png`)
  mark = app.lines.length
  app.send(`shot-screen ${remote}`)
  const shot = await app.waitFor('shot', (e) => e.path === remote, 20000, mark)
  const file = shot ? await app.via.vm.fetch(remote, join(ctx.shots, 'lane3-3-whisper-menu.png')) : null
  h.check('screenshot of the open Whisper menu', !!file, file ?? 'shot-screen failed')
  app.send('whisper-menu close')
  await app.waitFor('whisper-menu', (e) => e.open === '0', 5000, mark)
  mark = app.lines.length
  app.send('targets-editor open')
  const editor = await app.waitFor('targets-editor', () => true, 5000, mark)
  h.check('the voice targets editor opens', editor?.open === '1', editor?.line ?? 'no answer')
  await sleep(800)
  await app.screenshot('lane3-3-targets-editor')
  app.send('targets-editor close')
  await app.waitFor('targets-editor', (e) => e.open === '0', 5000, mark)
  await sleep(400)
}

/** caps.volumeShot (Windows, Linux): the local volume popover on bob's row (at 0%), as a screenshot. */
async function windowsVolumeShot(ctx, app, bob) {
  const mark = app.lines.length
  app.send(`volume-popover ${bob.name}`)
  const pop = await app.waitFor('volume-popover', () => true, 5000, mark)
  ctx.h.check(`the local volume popover opens on ${bob.name}'s row`, !!pop && pop.session !== '-', pop?.line ?? 'no answer')
  await sleep(700)
  await app.screenshot('lane3-3-volume-popover')
  if (ctx.caps.screenShots) {
    // It points at bob's row (the list rebuilds its rows on each change, and
    // a row just appended has no place yet: the popover once pointed at the
    // list's corner).
    const wm = app.lines.length
    app.send('volume-popover-where')
    const where = await app.waitFor('volume-popover-where', () => true, 5000, wm)
    const [, py, , ph] = (where?.pointing ?? '').split(',').map(Number)
    const [, ry, , rh] = (where?.row ?? '').split(',').map(Number)
    ctx.h.check(`the volume popover points at ${bob.name}'s row`, where?.open === '1' && rh > 0 && py === ry && ph === rh,
      where?.line ?? 'no answer')
    // The window's shot lays the popover over from its surface position; the
    // screen shows where the compositor really put it.
    const remote = app.via.remotePath(`${app.via.label}-volume-popover-screen.png`)
    const m = app.lines.length
    app.send(`desktop-shot ${remote}`)
    const shot = await app.waitFor('desktop-shot', (e) => e.path === remote, 20000, m)
    const file = shot ? await app.via.vm.fetch(remote, join(ctx.shots, 'lane3-3-volume-popover-screen.png')) : null
    ctx.h.check('screenshot of the screen with the volume popover', !!file, file ?? 'desktop-shot failed')
  }
  app.send('volume-popover off')
  await app.waitFor('volume-popover', (e) => e.session === '-', 5000, mark)
}

// ── step 4: server restart ──────────────────────────────────────────────────

/**
 * 4. Server restart, while the app sits in Side, self-muted: the app
 * reconnects by itself, its restore puts it back in Side and muted (as bob
 * sees it), and after unmuting and coming back to Root voice flows both
 * ways again. Then bob leaves and the app quits.
 */
export async function stepRestart(ctx) {
  const { h, args, ctl } = ctx
  const app = ctx.state.app
  const bob = await ensureBob(ctx)
  console.log('\n  4. Server restart while the app is in Side and self-muted')
  let mark = app.lines.length
  if (app.lines.filter((e) => e.word === 'channel').at(-1)?.name !== 'Side') {
    app.send('channel Side')
    const moved = await app.waitFor('channel', (e) => e.name === 'Side', 10000, mark)
    h.check('the app moves to Side', !!moved)
  }
  app.send('mute on')
  await sleep(1000)
  const before = app.lines.length
  ctl('restart')
  const lost = await app.waitFor('status', (e) => e.phase === 'reconnecting', 30000, before)
  h.check('the app notices the server went away', !!lost)
  const back = await app.waitFor('connected', () => true, 60000, before)
  h.check('the app reconnects by itself', !!back, back ? `session ${back.session}` : '')
  const restored = await app.waitFor('channel', (e) => e.name === 'Side', 20000, before)
  h.check('its restore puts it back in Side', !!restored)
  const bobBack = await h.connected(bob, 60000)
  h.check(`${bob.name} reconnects too`, bobBack)
  const mutedSeen = await bob.page
    .waitForFunction((n) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && u.selfMute), app.name, { timeout: 20000 })
    .then(() => true)
    .catch(() => false)
  h.check(`its restore re-applies its self-mute (as ${bob.name} sees it)`, mutedSeen)
  await app.screenshot('restored')
  app.send('mute off')
  mark = app.lines.length
  app.send('channel Root')
  await app.waitFor('channel', (e) => e.name === 'Root', 10000, mark)
  const again = await h.hearPeer(bob, appVoice(app), args.settle)
  if (!h.check(`after the restart ${bob.name} hears the app again`, again.heard, `ratio ${again.ratio.toFixed(1)}`)) await explain(bob, app)
  const appAgain = await app.hears(BOB, args.settle)
  h.check(`after the restart the app hears ${bob.name} again`, appAgain.heard, fmt(appAgain, BOB))
  await bob.close()
  ctx.state.bob = null
  const q1 = await app.quit()
  h.check('the QUIC app quits cleanly on "quit"', q1.code === 0, `exit ${q1.code ?? q1.signal}`)
}

// ── step 5: relay ───────────────────────────────────────────────────────────

/**
 * 5. Relay: a new app instance with NEO_TEST_TRANSPORT=relay and a web
 * client with ?transport=relay: both report the relay, hear each other, and
 * the server again relayed only ciphertext. Both stay up (the run's end
 * quits the app).
 */
export async function stepRelay(ctx) {
  const { h, args } = ctx
  console.log('\n  5. Relay forced on both sides')
  // A fresh capture: sessions restarted with the server.
  try {
    if (process.env.E2E_VOICE_TAP) writeFileSync(process.env.E2E_VOICE_TAP, '')
  } catch {
    /* the server recreates it */
  }
  const carol = await h.join({ name: `alicerelay${RUN}`, voice: 'alice', query: '?transport=relay', beforeGoto: NO_DENOISE })
  const relay = ctx.launch({ name: `${ctx.name}relay${RUN}`, label: 'relay', transport: 'relay' })
  const rconn = await relay.waitFor('connected', () => true, 45000)
  h.check('the relay app connects', !!rconn, rconn ? `session ${rconn.session}` : relay.stderr.slice(-3).join(' | '))
  h.check('the app reports the relay (forced)', rconn?.transport === 'relay', `transport=${rconn?.transport} fallback=${rconn?.fallback}`)
  const webRelay = await carol.page
    .waitForFunction(() => window.__mumbleNeo?.stats?.transport === 'relay', null, { timeout: 20000 })
    .then(() => true)
    .catch(() => false)
  h.check(`${carol.name} is on the relay`, webRelay)
  await h.seesAll(carol, [relay.name])
  const r1 = await h.hearPeer(carol, appVoice(relay), args.settle)
  h.check(`${carol.name} hears the app over the relay`, r1.heard, `ratio ${r1.ratio.toFixed(1)}`)
  const r2 = await relay.hears(ALICE, args.settle)
  h.check(`the app hears ${carol.name} over the relay`, r2.heard, fmt(r2, ALICE))
  const rring = await relay.waitFor('talking', (e) => e.name === carol.name && e.on === '1', 10000)
  h.check(`the app shows ${carol.name} talking`, !!rring)
  const shot = await relay.screenshot('live-join-relay')
  h.check('screenshot of the relay join', !!shot, shot ?? 'screenshot failed')
  await checkServerSawCiphertext(h, carol, { name: relay.name, signature: [TONE_HZ] }, Number(rconn?.session ?? 0), { label: "the app's voice over the relay" })
  await checkServerSawCiphertext(h, carol, carol, await sessionOf(carol, carol.name), { label: `${carol.name}'s voice over the relay` })
  ctx.state.relay = relay
  ctx.state.carol = carol
}

// ── identity (lane 3.4) ─────────────────────────────────────────────────────

/**
 * caps.drawnMenus (Windows, Linux): open a row's context menu ("menu user|channel <name>"), screenshot
 * it, close it: { label: enabled } as drawn (labels with _ for spaces), or null.
 */
async function menuOf(h, app, kind, target, shot) {
  app.send(`menu ${kind} ${target}`)
  const m = await app.next('menu', (e) => e.kind === kind, 10000)
  if (!m) return null
  await sleep(400)
  // "menushot": the main window with the menu's popup window laid over (a
  // plain "shot" leaves it out). caps.drawnMenus, like this helper.
  const vm = app.via.vm
  const remote = app.via.remotePath(`${app.via.label}-${shot}.png`)
  const mark = app.lines.length
  app.send(`menushot ${remote}`)
  const s = await app.waitFor('shot', (e) => e.path === remote, 20000, mark)
  mkdirSync(app.shots, { recursive: true })
  const file = s ? await vm.fetch(remote, join(app.shots, `${shot}.png`)) : null
  h.check(`screenshot of ${app.label}'s ${kind} menu on ${target}, open and laid over`, !!file && m.open === '1' && Number(s?.layers) >= 1,
    `${file ?? 'no shot'}, open=${m.open}, layers=${s?.layers}`)
  app.send('menu off')
  await app.next('menu', (e) => e.kind === 'off', 5000)
  return Object.fromEntries(m.items.split(',').filter(Boolean).map((p) => [p.slice(0, p.lastIndexOf(':')), p.endsWith(':1')]))
}

/**
 * Identity: the app registers (a web client sees it registered), creates a
 * link code that a web browser redeems on its join form (the browser becomes
 * the app's account, replacing the app's session), and a second app joining
 * with the admin bootstrap token is an admin. Screenshots of the identity,
 * server info, encryption and user info dialogs.
 */
export async function stepIdentity(ctx) {
  const { h } = ctx
  console.log('\n  lane 3.4: identity: register, link a browser with a code, the admin token')
  /** The web peer's own user (by its identity fingerprint), or null. */
  const webSelf = (peer) =>
    peer.page.evaluate(() => {
      const fp = window.__mumbleNeo?.identity?.fingerprint
      const u = (window.mumbleNeo?.getUsers() ?? []).find((x) => x.fingerprint === fp)
      return u ? { name: u.name, userId: u.userId ?? null } : null
    })
  const registeredSeen = (peer, name) =>
    peer.page
      .waitForFunction((n) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && u.userId !== undefined), name, { timeout: 15000 })
      .then(() => true)
      .catch(() => false)

  const watcher = await h.join({ name: `dave${RUN}`, beforeGoto: NO_DENOISE })
  const idApp = ctx.launch({ name: `${ctx.name}id${RUN}`, label: 'identity' })
  const idConn = await idApp.waitFor('connected', () => true, 45000)
  h.check('the identity app connects', !!idConn, idConn ? `session ${idConn.session}` : idApp.stderr.slice(-3).join(' | '))
  const self0 = await idApp.waitFor('self', () => true, 15000)
  h.check('it starts unregistered', self0?.registered === '0', self0?.line ?? 'no self line')
  await h.seesAll(watcher, [idApp.name])

  idApp.send('register')
  const reg = await idApp.waitFor('self', (e) => e.registered === '1', 15000)
  h.check('the app registers itself', !!reg, reg ? `user_id ${reg.user_id}` : '')
  h.check(`${watcher.name} sees the app registered`, await registeredSeen(watcher, idApp.name))
  idApp.send('keys')
  const keys = await idApp.next('keys', () => true, 10000)
  h.check("the account's key list holds the app's key", keys?.count === '1' && keys?.this === '1', keys?.line ?? 'no answer')

  // Windows and Linux (caps): what the Mac's suite does not drive (its menus are AppKit's, and
  // it has no "press"): the permission filter as drawn, for a registered
  // user who is not an admin, and the identity dialog's own link code.
  const { drawnMenus, liveInfo } = ctx.caps
  if (drawnMenus) {
    const um = await menuOf(h, idApp, 'user', watcher.name, 'lane34-menu-user-normal')
    h.check(`a normal user's menu on ${watcher.name}: Kick, Ban, Mute and Register disabled; direct message and Information enabled`,
      um?.['Kick…'] === false && um?.['Ban…'] === false && um?.['Mute'] === false && um?.['Register'] === false &&
      um?.['Send_direct_message'] === true && um?.['Information…'] === true, JSON.stringify(um))
    const rm = await menuOf(h, idApp, 'channel', 'Root', 'lane34-menu-root-normal')
    h.check('a normal user\'s Root menu: Server info only, no Registered users or Ban list',
      rm?.['Server_info…'] === true && !('Registered_users…' in (rm ?? {})) && !('Ban_list…' in (rm ?? {})) && rm?.['Edit_channel…'] === false,
      JSON.stringify(rm))
    idApp.send('dialog identity')
    await idApp.next('dialog', (e) => e.kind === 'identity', 10000)
    idApp.send('press Create Link Code')
    const pressed = await idApp.next('pressed', () => true, 5000)
    await sleep(1500)
    const shot = pressed && (await idApp.screenshot('lane34-linkcode-export'))
    h.check('the identity dialog creates and shows a link code (screenshot)', !!shot, shot || idApp.lines.filter((e) => e.word === 'error').slice(-1)[0]?.line || 'no press')
    idApp.send('dialog off')
    await idApp.next('dialog', (e) => e.kind === 'off', 5000)
  }

  idApp.send('linkcode')
  const lc = await idApp.next('linkcode', () => true, 10000)
  h.check('the app creates a link code', !!lc?.code, lc ? `${lc.code}, expires in ${lc.expires_in} s` : '')
  if (lc?.code) {
    // The join form's "Admin token or account link code" takes it.
    const mark34 = idApp.lines.length
    const linked = await h.join({ name: `erin${RUN}`, adminToken: lc.code })
    let me = null
    for (let i = 0; i < 40 && !me?.userId; i++) {
      me = await webSelf(linked).catch(() => null)
      if (!me?.userId) await sleep(250)
    }
    h.check('the browser that redeemed the code joins as the app\'s account', me?.userId === Number(reg?.user_id) && me?.name === idApp.name,
      `web self ${JSON.stringify(me)}, app user_id ${reg?.user_id}`)
    const replaced = await idApp.waitFor('status', (e) => e.error === 'session-replaced', 15000, mark34)
    h.check('the app\'s session is replaced by the linked browser', !!replaced, replaced?.line ?? '')
    await linked.close()
  }
  const q34 = await idApp.quit()
  h.check('the identity app quits cleanly on "quit"', q34.code === 0, `exit ${q34.code ?? q34.signal}`)

  const token = process.env.E2E_ADMIN_TOKEN
  if (!token) {
    h.check('the admin bootstrap token is known (E2E_ADMIN_TOKEN)', false, 'run.sh did not export it')
  } else {
    const adminApp = ctx.launch({ name: `${ctx.name}admin${RUN}`, label: 'admin', env: { NEO_TEST_ADMIN_TOKEN: token } })
    const aconn = await adminApp.waitFor('connected', () => true, 45000)
    h.check('the app joins with the admin token', !!aconn, aconn ? `session ${aconn.session}` : adminApp.stderr.slice(-3).join(' | '))
    const aself = await adminApp.waitFor('self', (e) => e.registered === '1', 15000)
    h.check('the admin token registers the app', !!aself, aself?.line ?? '')
    adminApp.send('admin')
    const adm = await adminApp.next('admin', () => true, 10000)
    h.check('the admin token makes the app admin (Register, Ban, the user list)',
      adm?.register === '1' && adm?.ban === '1' && adm?.userlist === 'ok', adm?.line ?? 'no answer')
    h.check(`${watcher.name} sees the admin app registered`, await registeredSeen(watcher, adminApp.name))

    if (drawnMenus) {
      // The admin's menus, against the normal user's above.
      const um = await menuOf(h, adminApp, 'user', watcher.name, 'lane34-menu-user-admin')
      h.check(`the admin's menu on ${watcher.name}: Kick, Ban, Mute enabled`,
        um?.['Kick…'] === true && um?.['Ban…'] === true && um?.['Mute'] === true, JSON.stringify(um))
      const rm = await menuOf(h, adminApp, 'channel', 'Root', 'lane34-menu-root-admin')
      h.check("the admin's Root menu: Registered users and Ban list, Edit channel enabled",
        rm?.['Registered_users…'] === true && rm?.['Ban_list…'] === true && rm?.['Edit_channel…'] === true, JSON.stringify(rm))
    }
    if (liveInfo) {
      // What the info dialogs show, from the live engine.
      adminApp.send('serverinfo')
      const si = await adminApp.next('serverinfo', () => true, 5000)
      h.check('server info: the live /api/v1/info (version, the pinned self-signed hash, the relay, who is online)',
        !!si && si.version !== '-' && Number(si.hashes) >= 1 && si.relay === '1' && /^\d+\//.test(si.online) && Number(si.online.split('/')[0]) >= 2,
        si?.line ?? 'no answer')
      const wfp = await watcher.page.evaluate(() => window.__mumbleNeo?.identity?.fingerprint ?? null).catch(() => null)
      adminApp.send(`userinfo ${watcher.name}`)
      const ui = await adminApp.next('userinfo', () => true, 20000)
      const norm = (f) => (f ?? '').toLowerCase().replace(/[^0-9a-f]/g, '')
      h.check(`user info of ${watcher.name}: live stats polled (3 samples), QUIC, its fingerprint, a ping`,
        !!ui && ui.samples === '3' && ui.transport === 'quic' && !!wfp && norm(ui.fingerprint) === norm(wfp) &&
        (Number(ui.ping_ms) > 0 || Number(ui.server_ping_ms) > 0), `${ui?.line ?? 'no answer'} (web fingerprint ${wfp})`)
    }

    // The dialogs, for the record (user info after a few polls, for its charts).
    for (const [cmd, shot, wait] of [
      ['identity', 'lane34-identity', 1500],
      ['serverInfo', 'lane34-server-info', 1000],
      ['encryption', 'lane34-encryption', 1000],
      [`userInfo ${watcher.name}`, 'lane34-user-info', 7000],
      ...(liveInfo ? [['classicWarning', 'lane34-classic-warning', 1000]] : []),
    ]) {
      adminApp.send(`dialog ${cmd}`)
      const d = await adminApp.next('dialog', (e) => e.kind !== 'off', 10000)
      await sleep(wait)
      const file = await adminApp.windowShot(d?.window, shot)
      h.check(`screenshot of the ${cmd.split(' ')[0]} dialog`, !!file, file ?? `window ${d?.window}`)
      if (ctx.caps.dialogSize && cmd.startsWith('userInfo')) {
        // Its body grows once the stats arrive ("Loading…" first): the
        // dialog shows it, or is as tall as the window lets it be.
        adminApp.send('dialog-size')
        const sz = await adminApp.next('dialog-size', () => true, 5000)
        const [height, content, win] = [Number(sz?.height), Number(sz?.content_height), Number(sz?.window_height)]
        h.check('the user info dialog is as tall as its charts and tables, or as the window allows',
          height > 0 && height >= Math.min(content, win * 0.75), sz?.line ?? 'no answer')
      }
      adminApp.send('dialog off')
      await adminApp.next('dialog', (e) => e.kind === 'off', 5000)
      await sleep(500)
    }

    if (liveInfo) {
      // Import: a second app redeems the admin's link code on joining
      // (NEO_TEST_LINK_CODE, the join form's "Admin token or account link
      // code") and signs in as that account, replacing the admin's session.
      adminApp.send('linkcode')
      const alc = await adminApp.next('linkcode', () => true, 10000)
      h.check('the admin app creates a link code', !!alc?.code, alc?.line ?? 'no answer')
      if (alc?.code && aself) {
        const markA = adminApp.lines.length
        const linkApp = ctx.launch({ name: `${ctx.name}link${RUN}`, label: 'linked', env: { NEO_TEST_LINK_CODE: alc.code } })
        const lself = await linkApp.waitFor('self', (e) => e.registered === '1', 45000)
        h.check('an app that joins with the code signs in as that account', lself?.user_id === aself.user_id && lself?.name === adminApp.name,
          `${lself?.line ?? 'no registered self line'}; account ${aself.user_id} ${adminApp.name}`)
        const replaced = await adminApp.waitFor('status', (e) => e.error === 'session-replaced', 15000, markA)
        h.check("the admin app's session is replaced by the linked app", !!replaced, replaced?.line ?? '')
        // Its first frames: the self line comes before the window has drawn the roster.
        await linkApp.waitFor('channel', () => true, 10000)
        await sleep(2500)
        const lshot = lself && (await linkApp.screenshot('lane34-linkcode-import'))
        h.check('screenshot of the linked app', !!lshot, lshot || '')
        const ql = await linkApp.quit()
        h.check('the linked app quits cleanly on "quit"', ql.code === 0, `exit ${ql.code ?? ql.signal}`)
      }
    }
    const qa = await adminApp.quit()
    h.check('the admin app quits cleanly on "quit"', qa.code === 0, `exit ${qa.code ?? qa.signal}`)
  }
  await watcher.close()
}

// ── step 6: avatars and comments (lane 3.5) ─────────────────────────────────

/** A picture drawn in the page (confetti on a gradient), encoded as `type`: the bytes. */
export async function drawnPicture(page, { w, h, type, seed = 7 }) {
  const b64 = await page.evaluate(
    async ({ w, h, type, seed }) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      const grad = g.createLinearGradient(0, 0, w, h)
      grad.addColorStop(0, '#f28c38')
      grad.addColorStop(1, '#5865f2')
      g.fillStyle = grad
      g.fillRect(0, 0, w, h)
      let s = seed
      const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
      for (let i = 0; i < 300; i++) {
        g.fillStyle = `hsl(${rnd() * 360} 70% ${40 + rnd() * 30}%)`
        g.beginPath()
        g.arc(rnd() * w, rnd() * h, 4 + rnd() * 30, 0, Math.PI * 2)
        g.fill()
      }
      const blob = await new Promise((r) => c.toBlob(r, type, 0.92))
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let out = ''
      for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(out)
    },
    { w, h, type, seed },
  )
  return Buffer.from(b64, 'base64')
}

/** A user as the web client knows it: avatar and comment hashes as hex. */
export function webUser(peer, name) {
  return peer.page.evaluate((n) => {
    const u = (window.mumbleNeo?.getUsers() ?? []).find((x) => x.name === n)
    if (!u) return null
    const hex = (b) => (b && b.length ? [...b].map((x) => x.toString(16).padStart(2, '0')).join('') : '')
    return { session: u.session, avatar: hex(u.avatarHash), comment: u.comment ?? '', commentHash: hex(u.commentHash) }
  }, name)
}

/**
 * 6. Avatars and comments: a web user sets an avatar through the web UI and
 * a new app instance fetches it (by hash, through libneo's blob streams) and
 * shows it; the app uploads an avatar (fitted under max_avatar_bytes), a
 * short comment (inline) and a long one (a COMMENT blob), and the web user
 * sees all three. Screenshots in .gate/logs/<prefix>-lane3-5/.
 */
export async function stepAvatars(ctx) {
  const { h } = ctx
  const dir = ctx.laneShots(5)
  /** A screenshot in the suite's folder (lane3-5-<name>) and the lane's (<name>). */
  const shot = async (app, name) => {
    const p = await app.screenshot(`lane3-5-${name}`)
    if (!p) return null
    mkdirSync(dir, { recursive: true })
    const out = join(dir, `${name}.png`)
    copyFileSync(p, out)
    return out
  }
  console.log('\n  6. Avatars and comments (lane 3.5)')
  const dana = await h.join({ name: `dana${RUN}` })
  try {
    // dana sets her avatar the way a person does: the voice bar's photo menu.
    const p = dana.page
    const jpeg = await drawnPicture(p, { w: 900, h: 600, type: 'image/jpeg' })
    await p.locator('footer[aria-label="Your voice"] button[aria-label="Your profile photo"]').click()
    const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
    await fc.setFiles({ name: 'dana.jpg', mimeType: 'image/jpeg', buffer: jpeg })
    const dialog = p.getByRole('dialog', { name: /avatar/i })
    await dialog.locator('.avatar-crop').waitFor({ timeout: 30000 })
    await until(async () => /^\d+ × \d+ · /.test((await dialog.locator('[data-avatar-readout]').textContent()) ?? ''), 20000)
    await dialog.getByRole('button', { name: 'Upload' }).click()
    const danaHash = (await until(async () => (await webUser(dana, dana.name))?.avatar, 15000)) || ''
    h.check(`${dana.name} sets an avatar in the web client`, danaHash.length === 64, danaHash || 'no avatar hash')

    const app = ctx.launch({ name: `${ctx.name}blob${RUN}`, label: 'blobs' })
    const conn = await app.waitFor('connected', () => true, 45000)
    h.check('the blobs app connects', !!conn, conn ? `session ${conn.session}` : app.stderr.slice(-3).join(' | '))
    const got = await app.waitFor('avatar', (e) => e.name === dana.name, 30000)
    h.check(`the app fetches ${dana.name}'s avatar by its hash and decodes it`, !!got && got.hash === danaHash && got.decoded === '1',
      got ? `hash ${got.hash} bytes ${got.bytes} decoded ${got.decoded}` : 'no avatar event')

    // The app's own avatar: a PNG file through the same pipeline as the dialog.
    const local = join(mkdtempSync(join(tmpdir(), 'neo-native-lane35-')), `${ctx.name}.png`)
    writeFileSync(local, await drawnPicture(p, { w: 1200, h: 800, type: 'image/png', seed: 11 }))
    const file = await app.via.putFile(local)
    app.send(`avatar ${file}`)
    const up = await app.next('avatar-uploaded', () => true, 30000)
    h.check('the app fits and uploads an avatar', !!up && up.hash?.length === 64, up ? `${up.px} px ${up.mime} ${up.bytes} bytes` : app.lines.filter((e) => e.word === 'error').map((e) => e.line).slice(-2).join(' | '))
    const seenAvatar = await until(async () => (await webUser(dana, app.name))?.avatar === up?.hash, 15000)
    h.check(`${dana.name} sees the app's avatar (same hash)`, !!seenAvatar)
    const appSession = Number(conn?.session ?? 0)
    const img = await until(() => p.locator(`.members [data-member-session="${appSession}"] img`).count(), 15000)
    h.check(`${dana.name}'s member list shows the app's picture, fetched from the server`, !!img)

    // Comments: a short one inline, a long one as a blob.
    const short = 'Hello from the **native** app'
    app.send(`comment ${short}`)
    const s1 = await app.next('comment-saved', () => true, 15000)
    h.check('the app saves a short comment inline', s1?.via === 'inline', s1?.line ?? 'no answer')
    const seenShort = await until(async () => (await webUser(dana, app.name))?.comment === short, 15000)
    h.check(`${dana.name} sees the app's comment`, !!seenShort)
    const long = `A longer comment from the native app, long enough to go up as a comment blob: ${'blob '.repeat(50)}done.`
    app.send(`comment ${long}`)
    const s2 = await app.next('comment-saved', () => true, 15000)
    const longHash = createHash('sha256').update(long).digest('hex')
    h.check('the app saves a long comment as a blob', s2?.via === 'blob' && s2?.hash === longHash, s2?.line ?? 'no answer')
    const seenLong = await until(async () => (await webUser(dana, app.name))?.commentHash === longHash, 15000)
    h.check(`${dana.name} sees the long comment by its hash`, !!seenLong)

    // Screenshots: dana's picture in the sidebar and her card; the dialogs.
    app.send(`inspect ${dana.name}`)
    await app.next('inspect', () => true, 5000)
    await sleep(800)
    const s = await shot(app, 'avatars-live')
    h.check('screenshot: avatars in the app', !!s, s ?? 'screenshot failed')
    app.send(`inspect ${app.name}`)
    await sleep(800)
    await shot(app, 'own-card-live')
    app.send(`avatar-dialog ${file}`)
    await app.next('dialog', (e) => e.kind === 'avatar', 5000)
    await sleep(1500)
    await shot(app, 'avatar-dialog-live')
    app.send('close-dialog')
    await sleep(1000)
    app.send('comment-dialog')
    await sleep(1000)
    await shot(app, 'comment-dialog-live')
    app.send('close-dialog')
    await sleep(1000) // the dialog's close animation: AppKit does not terminate under a sheet
    const q = await app.quit()
    h.check('the blobs app quits cleanly on "quit"', q.code === 0, `exit ${q.code ?? q.signal}`)
  } finally {
    await dana.close()
  }
}

// ── step 7: push to talk, mute, deafen (lane 3.2) ───────────────────────────

/**
 * 7. Voice controls: a fresh app and web client; push to talk (test mode's
 * "ptt down|up", the global key's path: real key events cannot be injected
 * reliably into a VM) lets the web client hear the app only while held;
 * self-mute silences it and shows as muted; self-deafen silences both ways
 * and shows as deafened.
 */
export async function stepVoiceControls(ctx) {
  const { h, args } = ctx
  console.log('\n  7. Voice controls: push to talk, mute, deafen')
  // Not dave${RUN}: the identity step's watcher had that name, and a closed
  // page's session can stay on the server for a while.
  const dave = await h.join({ name: `vic${RUN}`, voice: 'bob', beforeGoto: NO_DENOISE })
  const vc = ctx.launch({ name: `${ctx.name}vc${RUN}`, label: 'voice' })
  const vconn = await vc.waitFor('connected', () => true, 45000)
  h.check('the voice-controls app connects', !!vconn, vconn ? `session ${vconn.session}` : vc.stderr.slice(-3).join(' | '))
  await h.seesAll(dave, [vc.name])
  await vc.waitFor('user', (e) => e.name === dave.name, 15000)
  const src = appVoice(vc)
  /** dave sees the app's user with these flags ({ selfMute, selfDeaf }). */
  const userState = (want, ms = 10000) =>
    dave.page
      .waitForFunction(
        ([n, w]) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && Object.entries(w).every(([k, v]) => !!u[k] === v)),
        [vc.name, want],
        { timeout: ms },
      )
      .then(() => true)
      .catch(() => false)
  /**
   * Silence at dave from the app, after what was in flight drained: 3 s,
   * since under load (a 440 ms round trip was seen in the VM) the tail of
   * the voice and dave's playout buffer can outlast 1.5 s.
   */
  const silentAtDave = async () => {
    await sleep(3000)
    return h.waitForSilence(dave, src, 4000)
  }

  const vad = await h.hearPeer(dave, src, args.settle)
  h.check(`${dave.name} hears the app in voice activity`, vad.heard, `ratio ${vad.ratio.toFixed(1)}`)

  vc.send('mode ptt')
  h.check('the app switches to push to talk', !!(await vc.next('mode', (e) => e.mode === 'ptt', 5000)))
  const up1 = await silentAtDave()
  h.check(`push to talk, key up: ${dave.name} hears nothing`, up1.silent, `peak rms ${up1.peakRms.toFixed(3)}`)
  vc.send('ptt down')
  const down = await vc.next('ptt', (e) => e.down === '1', 5000)
  h.check('"ptt down" holds the push-to-talk input', !!down)
  const pttHeard = await h.hearPeer(dave, src, args.settle)
  if (!h.check(`push to talk, key down: ${dave.name} hears the app`, pttHeard.heard, `ratio ${pttHeard.ratio.toFixed(1)}`)) await explain(dave, vc)
  await vc.screenshot('voice-ptt-down')
  vc.send('ptt up')
  h.check('"ptt up" lets go', !!(await vc.next('ptt', (e) => e.down === '0', 5000)))
  const up2 = await silentAtDave()
  h.check(`push to talk, key released: ${dave.name} hears nothing again`, up2.silent, `peak rms ${up2.peakRms.toFixed(3)}`)
  // An app that reports its global keys ("neotest hotkeys", Windows, Linux)
  // also takes the real key paths: the in-window key through its key router,
  // and a real key event (SendInput; Mutter's RemoteDesktop) through its
  // global keyboard hook (the GlobalShortcuts portal).
  if (ctx.caps.keyPaths && vc.lines.some((e) => e.word === 'hotkeys')) await keyPaths(ctx, vc, dave, src, silentAtDave)

  vc.send('mode vad')
  await vc.next('mode', (e) => e.mode === 'vad', 5000)
  const back = await h.hearPeer(dave, src, args.settle)
  h.check(`back in voice activity, ${dave.name} hears the app`, back.heard, `ratio ${back.ratio.toFixed(1)}`)
  vc.send('mute on')
  h.check(`${dave.name} shows the app self-muted`, await userState({ selfMute: true, selfDeaf: false }))
  const muted = await silentAtDave()
  h.check(`muted: ${dave.name} hears nothing from the app`, muted.silent, `peak rms ${muted.peakRms.toFixed(3)}`)
  await vc.screenshot('voice-muted')
  vc.send('mute off')
  h.check(`${dave.name} shows the app unmuted`, await userState({ selfMute: false }))
  const unmuted = await h.hearPeer(dave, src, args.settle)
  h.check(`unmuted: ${dave.name} hears the app again`, unmuted.heard, `ratio ${unmuted.ratio.toFixed(1)}`)

  const before = await vc.hears(BOB, args.settle)
  h.check(`the app hears ${dave.name}`, before.heard, fmt(before, BOB))
  vc.send('deaf on')
  h.check(`${dave.name} shows the app deafened (and so muted)`, await userState({ selfDeaf: true, selfMute: true }))
  // The recording can trail real time by seconds in the VM (its virtual
  // output device does not render steadily), so poll for the silence as
  // hears() polls for a tone.
  let deaf = { error: 'not measured' }
  for (const end = Date.now() + args.settle; Date.now() < end; await sleep(300)) {
    deaf = await vc.heard(BOB, 1.5)
    if (!deaf.error && deaf.rms < 0.002) break
  }
  h.check(`deafened: the app hears nothing of ${dave.name}`, !deaf.error && deaf.rms < 0.002, fmt(deaf, BOB))
  const deafQuiet = await h.waitForSilence(dave, src, 3000)
  h.check(`deafened: ${dave.name} hears nothing from the app`, deafQuiet.silent, `peak rms ${deafQuiet.peakRms.toFixed(3)}`)
  await vc.screenshot('voice-deafened')
  vc.send('deaf off')
  h.check(`${dave.name} shows the app undeafened and unmuted`, await userState({ selfDeaf: false, selfMute: false }))
  const after = await vc.hears(BOB, args.settle)
  h.check(`undeafened: the app hears ${dave.name} again`, after.heard, fmt(after, BOB))
  if (ctx.caps.voiceDesktop) await voiceDesktop(ctx, vc, dave, src, userState)
  await dave.close()
  const qv = await vc.quit()
  h.check('the voice-controls app quits cleanly on "quit"', qv.code === 0, `exit ${qv.code ?? qv.signal}`)
}

// ── step 8: camera video ───────────────────────────────────────────

/** "camera frames": the app's per-camera counters, by session ("0" is its preview). */
export async function appCameraFrames(app) {
  const from = app.lines.length
  app.send('camera frames')
  await app.waitFor('camera-frames', (e) => e.total !== undefined, 8000, from)
  const out = {}
  for (const e of app.lines.slice(from)) if (e.word === 'camera-frames' && e.session !== undefined) out[e.session] = e
  return out
}

/** "cameras": the app's grid and wanted set (session lists) and its blocker. */
export async function appCameras(app) {
  const from = app.lines.length
  app.send('cameras')
  const e = await app.waitFor('cameras', () => true, 8000, from)
  const list = (s) => (!s || s === '-' ? [] : s.split(',').map(Number))
  return e ? { grid: list(e.grid), wanted: list(e.wanted), focus: e.focus, blocker: e.blocker } : null
}

/** "camera stats". */
export async function appCameraStats(app) {
  const from = app.lines.length
  app.send('camera stats')
  return app.waitFor('camera-stats', () => true, 8000, from)
}

/** The app decodes session's camera: its frame count grows between two polls, with a real picture. */
async function appDecodes(app, session, within = 20000) {
  const end = Date.now() + within
  let prev = null
  let last = null
  while (Date.now() < end) {
    last = (await appCameraFrames(app))[String(session)] ?? null
    if (prev && last && Number(last.frames) > Number(prev.frames) && Number(last.width) > 0 && Number(last.luma) > 20) return { ok: true, f: last }
    prev = last
    await sleep(1000)
  }
  return { ok: false, f: last }
}

const camText = (f) => (f ? `${f.frames} frames, ${f.width}x${f.height}, luma ${f.luma}${f.mirrored === '1' ? ', mirrored' : ''}` : 'no frames')

/** The web client's camera debug hook (window.__mumbleNeo.camera), data only. */
function webCamera(peer) {
  return peer.page.evaluate(() => {
    const c = window.__mumbleNeo?.camera
    if (!c) return null
    return JSON.parse(JSON.stringify({ local: c.local, viewers: c.viewers, subscriptions: c.subscriptions }))
  })
}

/** The web client draws session's camera: frames drawn advance, and the canvas holds a picture. */
async function webDecodes(peer, session, within = 20000) {
  const end = Date.now() + within
  let prev = null
  let detail = 'no viewer'
  let advancing = false
  while (Date.now() < end && !advancing) {
    const v = (await webCamera(peer))?.viewers?.[session] ?? null
    detail = `${prev?.framesRendered ?? '-'} -> ${v?.framesRendered ?? '-'}${v ? `, layer ${v.layerWidth}x${v.layerHeight}` : ''}`
    if (prev && v && v.framesRendered > prev.framesRendered) advancing = true
    prev = v
    if (!advancing) await sleep(1500)
  }
  const POINTS = [[0.2, 0.2], [0.5, 0.5], [0.8, 0.8], [0.3, 0.7], [0.7, 0.3]]
  const px = await until(async () => {
    const p = await peer.page.evaluate(([s, pts]) => window.__mumbleNeo?.camera?.samplePixels(s, pts) ?? null, [session, POINTS])
    if (!p || p.length === 0) return null
    const lum = p.map((c) => c[0] + c[1] + c[2])
    return p.some((c) => Math.max(c[0], c[1], c[2]) > 40) && Math.max(...lum) - Math.min(...lum) > 30 ? p : null
  }, 10000)
  return { ok: advancing && !!px, detail: `${detail}; ${px ? 'a picture' : 'no picture (black or flat)'}` }
}

/**
 * 8. Camera video (PLATFORM_CAPS.camera): a web client and the app in Root.
 * The app turns its camera on (test mode's synthetic test pattern through
 * the app's own VP9 encoder): the web client lists it, shows its badge and
 * tile and draws its pictures; the app shows its own preview, mirrored, and
 * sends both simulcast layers. The web client turns its camera on (Chromium's
 * fake device) and the app decodes it. A second app instance, in dark
 * appearance, watches both (libneo to libneo). Screenshots of the camera
 * grid in light and dark (and an enlarged tile) in .gate/logs/<prefix>-camera/.
 * Then both turn their cameras off and every grid clears.
 */
export async function stepCamera(ctx) {
  const { h } = ctx
  if (!ctx.caps.camera) {
    console.log('\n  8. Camera video: not on this platform yet (PLATFORM_CAPS.camera)')
    return
  }
  console.log('\n  8. Camera video: the app and a web client send and watch cameras')
  const dir = join(ROOT, `.gate/logs/${ctx.prefix}-camera`)
  const web = await h.join({ name: `vera${RUN}` })
  await h.connected(web)
  await web.context.grantPermissions(['microphone', 'camera'], { origin: new URL(h.url).origin }).catch(() => undefined)
  const app = ctx.launch({ name: `${ctx.name}cam${RUN}`, label: 'camera', env: { NEO_TEST_CAMERA: 'synthetic' } })
  const dark = { app: null }
  try {
    const conn = await app.waitFor('connected', () => true, 45000)
    h.check('camera: the app connects', !!conn, conn ? `session ${conn.session}` : app.stderr.slice(-3).join(' | '))
    await h.seesAll(web, [app.name])
    const appS = Number(conn?.session ?? (await sessionOf(web, app.name)))
    const ready = await until(async () => {
      const c = await appCameras(app)
      return c && c.blocker === '-' ? c : null
    }, 10000)
    h.check('camera: nothing stops the app from turning its camera on', !!ready, JSON.stringify(ready))

    // The app's camera, watched by the web client.
    app.send('camera on')
    const live = await app.waitFor('camera', (e) => e.phase === 'live' || (e.phase === 'idle' && e.error !== '-'), 20000)
    h.check('camera: the app turns its camera on (synthetic test pattern, its own VP9 encoder)', live?.phase === 'live', live?.line ?? 'no camera line')
    h.check('…720p at 30 fps under Auto', live?.width === '1280' && live.height === '720' && live.fps === '30' && live.quality === 'auto', live ? `${live.width}x${live.height}@${live.fps} ${live.quality}` : '')
    const roster = await until(() => web.page.evaluate((n) => (window.mumbleNeo?.getUsers() ?? []).find((u) => u.name === n)?.camera ?? null, app.name), 10000)
    h.check(`${web.name}'s roster has the app's camera`, roster?.height === 720, JSON.stringify(roster))
    h.check(`${web.name} sees the app's camera badge`, !!(await until(async () => (await web.page.locator(`[data-camera-badge="${appS}"]`).count()) >= 1, 10000)))
    h.check(`${web.name}'s grid shows the app's tile`, !!(await until(async () => (await web.page.locator(`[data-camera-tile="${appS}"]`).count()) === 1, 10000)))
    const webSees = await webDecodes(web, appS)
    h.check(`${web.name} decodes and draws the app's camera`, webSees.ok, webSees.detail)
    const preview = await until(async () => {
      const f = (await appCameraFrames(app))['0']
      return f && Number(f.frames) > 5 ? f : null
    }, 10000)
    h.check('the app shows its own preview, mirrored', preview?.mirrored === '1' && Number(preview.luma) > 20, camText(preview))
    const sent = await until(async () => {
      const s = await appCameraStats(app)
      return s && s.layers === '1280x720,640x360' && Number(s.send_fps) > 5 ? s : null
    }, 15000)
    h.check('the app sends both simulcast layers (720p and 360p)', !!sent, sent?.line ?? (await appCameraStats(app))?.line)

    // The web client's camera, watched by the app.
    await web.page.locator('[data-camera-toggle]').first().click()
    const webLive = await until(async () => ((await webCamera(web))?.local?.phase === 'live' ? (await webCamera(web)).local : null), 15000)
    h.check(`${web.name} turns their camera on`, !!webLive, JSON.stringify((await webCamera(web))?.local))
    const webS = await sessionOf(web, web.name)
    const shown = await until(async () => {
      const c = await appCameras(app)
      return c && c.grid.includes(webS) && c.wanted.includes(webS) ? c : null
    }, 15000)
    h.check(`the app's grid shows ${web.name}'s camera and asks for it`, !!shown, JSON.stringify(shown ?? (await appCameras(app))))
    const appSees = await appDecodes(app, webS)
    h.check(`the app decodes ${web.name}'s camera (frames keep coming, a picture)`, appSees.ok, camText(appSees.f))
    const viewing = await until(async () => {
      const s = await appCameraStats(app)
      return s && s.view.split(',').some((v) => v.startsWith(`${webS}:`)) ? s : null
    }, 10000)
    h.check(`libneo reports watching ${web.name}'s camera`, !!viewing, viewing?.view ?? '')
    await sleep(500)
    const light = await app.screenshot('camera-grid-light', dir)
    h.check('screenshot of the camera grid (light)', !!light, light ?? 'screenshot failed')

    // A second app, dark: watches the first app's camera and the web client's.
    dark.app = ctx.launch({ name: `${ctx.name}cam2${RUN}`, label: 'camera-dark', env: { NEO_TEST_CAMERA: 'synthetic', NEO_APPEARANCE: 'dark' } })
    const conn2 = await dark.app.waitFor('connected', () => true, 45000)
    h.check('camera: a second app connects (dark)', !!conn2)
    const both = await until(async () => {
      const c = await appCameras(dark.app)
      return c && c.grid.includes(appS) && c.grid.includes(webS) ? c : null
    }, 15000)
    h.check('the second app shows both cameras', !!both, JSON.stringify(both ?? (await appCameras(dark.app))))
    const appToApp = await appDecodes(dark.app, appS)
    h.check("the second app decodes the first app's camera (libneo to libneo)", appToApp.ok, camText(appToApp.f))
    const webToApp = await appDecodes(dark.app, webS)
    h.check(`the second app decodes ${web.name}'s camera`, webToApp.ok, camText(webToApp.f))
    await sleep(500)
    const darkShot = await dark.app.screenshot('camera-grid-dark', dir)
    h.check('screenshot of the camera grid (dark)', !!darkShot, darkShot ?? 'screenshot failed')
    dark.app.send(`camera focus ${app.name}`)
    const focused = await until(async () => {
      const c = await appCameras(dark.app)
      return c && c.focus === String(appS) ? c : null
    }, 5000)
    h.check("the second app enlarges the first app's camera", !!focused)
    await sleep(700)
    await dark.app.screenshot('camera-focus-dark', dir)

    // Off again: every grid clears.
    await web.page.locator('[data-camera-toggle]').first().click()
    const gone = await until(async () => {
      const c = await appCameras(app)
      return c && !c.grid.includes(webS) ? c : null
    }, 15000)
    h.check(`${web.name} turns their camera off: the app's grid drops it`, !!gone, JSON.stringify(gone ?? (await appCameras(app))))
    const mark = app.lines.length
    app.send('camera off')
    const off = await app.waitFor('camera', (e) => e.phase === 'idle', 10000, mark)
    h.check('the app turns its camera off', !!off && off.error === '-', off?.line ?? '')
    h.check(`${web.name}'s tile of the app clears`, !!(await until(async () => (await web.page.locator(`[data-camera-tile="${appS}"]`).count()) === 0, 15000)))
    const clear = await until(async () => {
      const c = await appCameras(dark.app)
      return c && c.grid.length === 0 ? c : null
    }, 15000)
    h.check("the second app's grid is empty again", !!clear, JSON.stringify(clear ?? (await appCameras(dark.app))))
  } finally {
    await web.close()
  }
}
