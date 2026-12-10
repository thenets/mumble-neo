/**
 * What the native capture scripts (windows.mjs, linux.mjs) share: argument
 * flags, a promise around execFile, the demo scene (its own or a running
 * one, as docs/screenshots.md describes) and the PNG compression web.mjs
 * does too.
 */
import { spawn, execFile, execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..')

/** --name value, or the fallback. */
export function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

/** Whether --name was given. */
export const has = (name) => process.argv.includes(`--${name}`)

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A command's stdout (inherit: its output on this terminal instead); throws with its stderr's tail. */
export function execp(cmd, args, { timeout = 120000, inherit = false } = {}) {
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

// --- the scene -----------------------------------------------------------------------

let sceneProc = null

/** Starts scene.mjs on `port` with the automatic chat off; resolves with its ready JSON. */
export function startScene(port) {
  return new Promise((res, rej) => {
    sceneProc = spawn(process.execPath, [join(SHOTS, 'scene.mjs'), '--port', String(port), '--no-auto-chat'], { stdio: ['pipe', 'pipe', 'inherit'] })
    sceneProc.on('exit', (code) => rej(new Error(`the scene exited (${code}) before it was ready`)))
    createInterface({ input: sceneProc.stdout }).on('line', (line) => {
      if (line.startsWith('SCENE READY ')) res(JSON.parse(line.slice('SCENE READY '.length)))
      else if (process.env.SHOTS_VERBOSE) console.log(`  ${line}`)
    })
  })
}

/** A running scene's ready JSON, from its control URL or its page URL. */
export async function attachScene(url) {
  const u = new URL(url)
  const control = u.protocol === 'https:' ? `http://127.0.0.1:${Number(u.port) + 1}/` : u.href
  const r = await fetch(new URL('info', control))
  if (!r.ok) throw new Error(`${control}info answered ${r.status}`)
  return r.json()
}

/** GET a path of the scene's control port (chat, auto-chat/off, ...), waiting for its answer. */
export async function control(info, path) {
  const r = await fetch(new URL(path, info.control), { signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  await r.text()
}

/** Stops the scene startScene started (none: nothing). */
export async function stopScene() {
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

// --- the pictures --------------------------------------------------------------------

function haveCmd(cmd) {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** pngquant and oxipng over a PNG, in place, if they are installed (as web.mjs). */
export function compress(path) {
  if (haveCmd('pngquant')) {
    try {
      execFileSync('pngquant', ['--quality=85-100', '--speed=1', '--force', '--skip-if-larger', '--output', path, path], { stdio: 'ignore' })
    } catch {
      // quality floor not met, or larger: keep the original
    }
  }
  if (haveCmd('oxipng')) execFileSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', path], { stdio: 'ignore' })
}
