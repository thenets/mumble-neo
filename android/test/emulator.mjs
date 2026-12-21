import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { sleep } from '../../web/integration/harness.mjs'

const PACKAGE = 'org.thenets.mumbleneo.debug'
const ACTIVITY = `${PACKAGE}/org.thenets.mumbleneo.MainActivity`
const shellQuote = (arg) => /^[a-zA-Z0-9_./:+=,@%~-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`

/** One isolated debug app on a designated Android emulator, under user 0. */
export class AndroidEmulator {
  static devices = []
  static busy = new Set()

  constructor() {
    this.serial = AndroidEmulator.devices.find((serial) => !AndroidEmulator.busy.has(serial))
    if (!this.serial || !/^emulator-\d+$/.test(this.serial)) {
      throw new Error('no free Android emulator in ANDROID_SERIALS')
    }
    AndroidEmulator.busy.add(this.serial)
    this.id = randomUUID()
    this.dir = `files/neo-test/${this.id}`
    this.commands = Promise.resolve()
    this.done = false
  }

  adb(args, input) {
    return new Promise((resolve, reject) => {
      // Resolve adb through PATH so the local adb guard remains in effect.
      const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
      const path = [process.env.PATH, sdk && join(sdk, 'platform-tools')].filter(Boolean).join(delimiter)
      const child = execFile('adb', ['-s', this.serial, ...args], {
        env: { ...process.env, PATH: path },
        encoding: 'buffer', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr.toString().trim() || `adb failed (${err.code ?? 'timeout'})`))
        else resolve(stdout)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
  }

  shell(args, input) {
    return this.adb(['shell', '-T', ...args.map(shellQuote)], input)
  }

  private(args, input) {
    return this.shell(['run-as', PACKAGE, '--user', '0', ...args], input)
  }

  recordPath() {
    return `${this.dir}/record.wav`
  }

  start(env, { onLine, onExit, onStderr }) {
    this.exit = onExit
    this.stderr = onStderr
    this.starting = this.launch(env)
    this.starting.then(() => this.follow(onLine)).catch((err) => {
      this.stderr([`Android launch failed: ${err.message}`])
      return this.complete({ code: null, signal: 'Android launch failed' })
    })
  }

  async launch(env) {
    await this.shell(['am', 'force-stop', '--user', '0', PACKAGE])
    await this.private(['mkdir', '-p', this.dir])
    await this.private(['touch', `${this.dir}/commands`, `${this.dir}/lines`])
    const extras = { ...env, NEO_TEST_RUN: this.id }
    if (extras.NEO_TEST_JOIN) {
      const url = new URL(`https://${extras.NEO_TEST_JOIN}`)
      if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) url.hostname = '10.0.2.2'
      extras.NEO_TEST_JOIN = url.host
    }
    const args = ['am', 'start', '-W', '--user', '0', '-a', 'android.intent.action.MAIN', '-n', ACTIVITY]
    for (const [name, value] of Object.entries(extras)) args.push('--es', name, String(value))
    const result = (await this.shell(args)).toString()
    if (!result.includes('Status: ok')) throw new Error(result.trim().split('\n').at(-1) || 'Activity did not start')
  }

  async follow(onLine) {
    let lineNumber = 1
    let idle = 0
    while (!this.done) {
      const output = await this.private(['tail', '-n', `+${lineNumber}`, `${this.dir}/lines`])
      const lines = output.toString().split('\n')
      lines.pop()
      for (const line of lines) {
        lineNumber++
        onLine(line)
        if (line === 'neotest quit') {
          await this.shell(['am', 'force-stop', '--user', '0', PACKAGE])
          return this.complete({ code: 0, signal: null })
        }
      }
      idle = lines.length > 0 ? 0 : idle + 1
      if (idle >= 10) {
        idle = 0
        const pid = await this.private(['pidof', PACKAGE]).catch(() => null)
        if (!pid?.length && !this.done) {
          return this.complete({ code: null, signal: 'Android process exited before neotest quit' })
        }
      }
      await sleep(120)
    }
  }

  write(line) {
    this.commands = this.commands.then(async () => {
      await this.starting
      if (this.done) return
      const encoded = Buffer.from(line).toString('base64')
      await this.private(['tee', '-a', `${this.dir}/commands`], `${encoded}\n`)
    }).catch((err) => this.stderr([`Android command failed: ${err.message}`]))
  }

  async complete(result) {
    if (this.done) return
    this.done = true
    const files = ['commands', 'lines', 'record.wav', 'avatar.png'].map((file) => `${this.dir}/${file}`)
    await this.private(['rm', '-f', ...files]).catch(() => undefined)
    await this.private(['rmdir', this.dir]).catch(() => undefined)
    AndroidEmulator.busy.delete(this.serial)
    this.exit(result)
  }

  kill() {
    void this.shell(['am', 'force-stop', '--user', '0', PACKAGE])
      .catch((err) => this.stderr([`Android cleanup failed: ${err.message}`]))
      .finally(() => this.complete({ code: null, signal: 'force-stop' }))
  }

  async tail(record, seconds) {
    try {
      const header = await this.private(['head', '-c', '44', record])
      if (header.length < 44 || header.toString('ascii', 0, 4) !== 'RIFF' ||
          header.readUInt16LE(20) !== 1 || header.readUInt16LE(34) !== 16) {
        return { error: 'no PCM WAV recording' }
      }
      const rate = header.readUInt32LE(24)
      // The writer finalizes the WAV chunk length on close. Keep the read
      // window aligned with complete samples while a new frame is written.
      const length = Number((await this.private(['stat', '-c', '%s', record])).toString())
      const frames = Math.min(Math.floor((length - 44) / 2), Math.floor(rate * seconds))
      if (frames <= 0) return { error: 'empty recording' }
      const pcm = await this.private(['dd', `if=${record}`, 'ibs=2', 'obs=4096',
        `skip=${Math.floor((length - 44) / 2) + 22 - frames}`, `count=${frames}`, 'status=none'])
      const samples = new Float32Array(Math.floor(pcm.length / 2))
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
      return { rate, samples }
    } catch (err) {
      return { error: err.message }
    }
  }

  async screenshot(app, out) {
    const png = await this.adb(['exec-out', 'screencap', '-p'])
    if (png.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null
    writeFileSync(out, png)
    return out
  }

  windowShot(app, id, out) {
    return id === 'main' ? this.screenshot(app, out) : null
  }

  async putFile(local) {
    await this.private(['tee', `${this.dir}/avatar.png`], readFileSync(local))
    return 'avatar.png'
  }

}
