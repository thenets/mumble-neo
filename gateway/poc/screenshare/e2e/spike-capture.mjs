/**
 * Spike: can this Chromium do getDisplayMedia at all?
 *
 * Everything downstream depends on the answer, so it is checked first and in
 * isolation. Chromium exposes four auto-selection flags, verified present in the
 * installed binary, that remove the interactive picker:
 *
 *   --auto-select-tab-capture-source-by-title   a specific tab
 *   --auto-accept-this-tab-capture             this tab, no prompt
 *   --auto-select-window-capture-source-by-title  an OS window (needs a real X display)
 *   --auto-select-screen-capture-source          the whole screen (needs a real X display)
 *
 * The first two work without a display; the last two need Xvfb. This spike tries
 * the cheap one first and reports which paths are actually available rather than
 * failing on the first miss.
 */
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { startDisplay } from './xvfb.mjs'

// getDisplayMedia requires a secure context. localhost counts as one; a data: URL
// does not, and that alone is enough to make the API unavailable. So the spike
// serves a real page over HTTP rather than inlining HTML.
const PAGE = `<!doctype html><title>${'${TITLE}'}</title><body style="margin:0;background:#0a5"></body>`

function serve() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(PAGE)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }))
  })
}

const BASE = {
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-fake-ui-for-media-stream',
    '--auto-accept-this-tab-capture',
  ],
}

const TITLE = 'SCREENSHOT-TARGET'

const { server: httpServer, url: pageURL } = await serve()

async function tryCapture(name, args, { headless = true, env } = {}) {
  let browser
  try {
    browser = await chromium.launch({ ...BASE, args, channel: 'chromium', headless, env })
    const ctx = await browser.newContext({ permissions: ['camera'] })
    const page = await ctx.newPage()
    await page.goto(pageURL)

    const result = await page.evaluate(async () => {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        return { ok: false, why: 'getDisplayMedia is undefined' }
      }
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: 5 },
          audio: false,
        })
        const track = stream.getVideoTracks()[0]
        const settings = track.getSettings()
        // A zero-size track means capture "succeeded" but delivers nothing.
        const size = { w: settings.width ?? 0, h: settings.height ?? 0 }
        track.stop()
        return {
          ok: true,
          label: track.label,
          size,
          hasFrames: size.w > 0 && size.h > 0,
        }
      } catch (e) {
        return { ok: false, why: `${e.name}: ${e.message}` }
      }
    })
    return result
  } catch (e) {
    return { ok: false, why: `launch failed: ${e.message}` }
  } finally {
    await browser?.close()
  }
}

let display = null
const attempts = [
  ['headless, tab by title', [...BASE.args, `--auto-select-tab-capture-source-by-title=${TITLE}`], {}],
]

// If headless cannot produce frames, the fallback is a real display. Tab capture
// needs a compositor; an Xvfb screen gives it one.
console.log('  trying headless first, then an Xvfb display\n')
try {
  display = await startDisplay()
  console.log(`  virtual display ready on ${display.display} (${display.width}x${display.height})\n`)
  attempts.push(
    ['xvfb, this tab', [...BASE.args], { headless: false, env: display.env }],
    ['xvfb, tab by title', [...BASE.args, `--auto-select-tab-capture-source-by-title=${TITLE}`], { headless: false, env: display.env }],
    ['xvfb, whole screen', [...BASE.args, '--auto-select-screen-capture-source'], { headless: false, env: display.env }],
    ['xvfb, window by title', [...BASE.args, `--auto-select-window-capture-source-by-title=${TITLE}`], { headless: false, env: display.env }],
  )
} catch (e) {
  console.log(`  Xvfb unavailable: ${e.message}\n`)
}

let anyWorked = false
for (const [name, args, opts] of attempts) {
  const r = await tryCapture(name, args, opts)
  const verdict = r.ok
    ? `OK label=${JSON.stringify(r.label)} size=${r.size.w}x${r.size.h}${r.hasFrames ? '' : '  *** ZERO-SIZED ***'}`
    : `FAIL ${r.why}`
  console.log(`  ${name.padEnd(28)} ${verdict}`)
  if (r.ok && r.hasFrames) anyWorked = true
}

console.log('')
httpServer.close()
await display?.close()

console.log(anyWorked
  ? 'SPIKE PASS: browser screen capture is available with no display server.'
  : 'SPIKE FAIL: getDisplayMedia produced nothing usable.')
process.exit(anyWorked ? 0 : 1)
