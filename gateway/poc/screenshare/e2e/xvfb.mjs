/**
 * A throwaway virtual X display.
 *
 * getDisplayMedia needs a compositor to read frames from. Headless has none, which
 * is why capture fails with NotReadableError there. An Xvfb display gives the X11
 * capturer a real (if synthetic) screen to grab, so a headed browser under it can
 * capture for real.
 */
import { spawn } from 'node:child_process'

/** Start Xvfb on the first free display number and wait until it answers. */
export async function startDisplay({ width = 1280, height = 800, depth = 24 } = {}) {
  const display = await findFreeDisplay()
  const proc = spawn(
    'Xvfb',
    [`:${display}`, '-screen', '0', `${width}x${height}x${depth}`, '-nolisten', 'tcp'],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )

  let stderr = ''
  proc.stderr.on('data', (d) => { stderr += d.toString() })

  // Xvfb has no readiness signal, so poll until the socket it creates is dialable.
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    if (await xSocketReady(display)) {
      return {
        display: `:${display}`,
        width,
        height,
        env: { DISPLAY: `:${display}` },
        async close() {
          proc.kill('SIGTERM')
          await new Promise((r) => {
            proc.once('exit', r)
            setTimeout(r, 2000)
          })
        },
      }
    }
    if (proc.exitCode !== null) {
      throw new Error(`Xvfb exited with ${proc.exitCode}: ${stderr.trim()}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  proc.kill('SIGTERM')
  throw new Error(`Xvfb on :${display} did not become ready: ${stderr.trim()}`)
}

function xSocketReady(display) {
  return new Promise((resolve) => {
    // The lock file appears only once the server is accepting connections.
    import('node:fs').then(({ existsSync }) => resolve(existsSync(`/tmp/.X11-unix/X${display}`)))
  })
}

async function findFreeDisplay() {
  const { existsSync } = await import('node:fs')
  for (let n = 90; n < 130; n++) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`)) return n
  }
  throw new Error('no free X display number found')
}
