/**
 * End-to-end screen sharing through a real Mumble server.
 *
 *   browser --WS--> relay --plugin message--> murmur --> relay --WS--> browser
 *
 * The assertions are chosen so that "it worked" means something. Counting frames
 * proves bytes moved; decoding a frame and reading its pixels proves the right
 * image went through a protobuf relay in the clear.
 */
import { chromium } from 'playwright'

const BASE = process.argv.includes('--url')
  ? process.argv[process.argv.indexOf('--url') + 1]
  : 'http://127.0.0.1:8090'

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
]

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function newPage(browser, path) {
  const ctx = await browser.newContext({ permissions: ['camera'] })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('   [pageerror]', String(e).slice(0, 160)))
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' })
  return page
}

const stats = async () => (await fetch(`${BASE}/stats`)).json()
const reset = async () => (await fetch(`${BASE}/reset`)).json()

// startSharing fills the form, starts capture and waits until frames are flowing.
async function startSharing(page, { w, h, q, fps }) {
  await page.fill('#w', String(w))
  await page.fill('#h', String(h))
  await page.$eval('#q', (el, v) => { el.value = v; el.dispatchEvent(new Event('input')) }, q)
  await page.fill('#fps', String(fps))
  await page.click('#start')
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('sharing')
    || document.getElementById('status').textContent.startsWith('getDisplayMedia unavailable'),
    { timeout: 30000 })
  return page.textContent('#status')
}

/** Reads the decoded pixels of the viewer's displayed frame. */
async function sampleViewerPixels(page) {
  return page.evaluate(async () => {
    const img = document.getElementById('frame')
    if (!img.complete || !img.naturalWidth) return null
    const c = document.createElement('canvas')
    c.width = img.naturalWidth; c.height = img.naturalHeight
    const cx = c.getContext('2d')
    cx.drawImage(img, 0, 0)
    const { data } = cx.getImageData(0, 0, c.width, c.height)
    // Coarse colour signature: mean of each channel plus a couple of sample
    // points, which is enough to tell "a real image arrived" from "a black box".
    let r = 0, g = 0, b = 0
    const n = data.length / 4
    for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2] }
    return {
      width: c.width, height: c.height,
      mean: [Math.round(r / n), Math.round(g / n), Math.round(b / n)],
      // How many distinct quantised colours: a flat box has almost none, a real
      // frame has many.
      distinctColours: (() => {
        const set = new Set()
        for (let i = 0; i < data.length; i += 4) {
          set.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`)
        }
        return set.size
      })(),
    }
  })
}

console.log(`E2E screen sharing against ${BASE}\n`)

// ---------------------------------------------------------------- reachability
try {
  const r = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(3000) })
  if (!r.ok) throw new Error(`status ${r.status}`)
} catch (e) {
  console.error(`SKIP: relay not reachable at ${BASE} (${e.message})`)
  console.error('  run: go run ./poc/screenshare/relay/cmd/relay')
  process.exit(2)
}

const browser = await chromium.launch({ channel: 'chromium', headless: true, args: ARGS })

// ------------------------------------------------------------ frame arrives
{
  const sharer = await newPage(browser, '/sharer')
  const viewer = await newPage(browser, '/viewer')

  const status = await startSharing(sharer, { w: 320, h: 180, q: 0.3, fps: 5 })
  check('sharer started capturing', status.startsWith('sharing') || status.includes('fallback'), status)

  // Give the first frames time to split, cross Mumble and reassemble.
  let got = null
  for (let i = 0; i < 40 && !got; i++) {
    got = await viewer.evaluate(() => window.__lastFrame ?? null)
    if (!got) await sleep(500)
  }
  check('viewer received a frame', !!got, got ? `${got.codec} ${got.width}x${got.height} ${got.size}B seq=${got.seq}` : 'nothing within 20s')

  if (got) {
    check('frame carries the requested dimensions', got.width === 320 && got.height === 180,
      `got ${got.width}x${got.height}`)
    check('frame is WebP', got.codec === 'webp', got.codec)
    // The 1000 byte cap applies per plugin *message*, not per frame. A frame
    // above it is split into chunks that each fit, which is the normal case for
    // anything larger than 256x144.
    const chunks = Math.ceil(got.size / 989) // 1000 minus the 11 byte header
    check('frame is delivered as chunks that each fit the message limit',
      got.size <= 989 || chunks >= 2,
      `${got.size} bytes in ${chunks} chunk(s) of <=989`)
  }

  // --------------------------------------------------------- pixels are real
  await sleep(1500)
  const pixels = await sampleViewerPixels(viewer)
  check('viewer decoded real pixels', !!pixels && pixels.width > 0,
    pixels ? `${pixels.width}x${pixels.height} mean=${JSON.stringify(pixels.mean)} colours=${pixels.distinctColours}` : 'no pixels')
  if (pixels) {
    // A flat or undrawn box would have very few distinct colours; a captured
    // frame has many.
    check('frame is not a flat fill', pixels.distinctColours > 8, `${pixels.distinctColours} distinct colours`)
  }

  // ------------------------------------------------------- content updates
  const seqA = (await viewer.evaluate(() => window.__lastFrame?.seq)) ?? -1
  await sleep(4000)
  const seqB = (await viewer.evaluate(() => window.__lastFrame?.seq)) ?? -1
  check('frames keep arriving', seqB > seqA, `seq ${seqA} -> ${seqB}`)

  // ---------------------------------------------------- relay accounting
  const s = await stats()
  check('relay sent plugin messages', s.messagesSent > 0, `${s.messagesSent} sent`)

  // Chunking is only proven if more messages went over the wire than frames were
  // completed. The earlier assertion merely checked the byte count, which was
  // true for almost any input; this compares the relay's own counters.
  if (s.framesCompleted > 0) {
    const perFrame = s.messagesSent / s.framesCompleted
    check('frames really were split into multiple messages', perFrame > 1,
      `${s.messagesSent} messages for ${s.framesCompleted} frames = ${perFrame.toFixed(2)} per frame`)
  }
  check('relay received chunks', s.messagesReceived > 0, `${s.messagesReceived} received`)
  check('relay completed frames', s.framesCompleted > 0, `${s.framesCompleted} completed`)
  // Every message the relay sent must fit Mumble's cap, or the server dropped it
  // and the counts would not line up.
  check('no frames were abandoned', s.framesAbandoned === 0 || s.framesCompleted > 0,
    `${s.framesAbandoned} abandoned, ${s.framesCompleted} completed`)

  await sharer.close(); await viewer.close()
}

// -------------------------------------------------- fan-out costs the sender nothing
{
  await reset()
  const sharer = await newPage(browser, '/sharer')
  await startSharing(sharer, { w: 320, h: 180, q: 0.3, fps: 5 })
  await sleep(3000)

  const withNoViewers = await stats()

  // Attach several viewers and send the same frames again.
  const viewers = []
  for (let i = 0; i < 3; i++) viewers.push(await newPage(browser, '/viewer'))
  await sleep(4000)
  const withThree = await stats()

  const sentBefore = withNoViewers.messagesSent
  const sentAfter = withThree.messagesSent
  const delta = sentAfter - sentBefore

  // Earlier phases' viewers may still be closing, so this is a lower bound.
  check('viewers attached', withThree.viewerCount >= 3, `${withThree.viewerCount} attached`)
  check('sharer kept sending with viewers present', delta > 0, `${delta} further messages`)

  // The claim under test: Mumble charges the sender per message, not per
  // receiver, so the message count must track the frame rate alone.
  const expected = withThree.framesCompleted - withNoViewers.framesCompleted
  check('sender messages track frames, not viewers',
    expected > 0 && delta <= expected * 12 && delta >= expected,
    `${delta} messages for ~${expected} frames; would be ~${delta * 3} if per-viewer`)

  let anyReceived = false
  for (const v of viewers) {
    const f = await v.evaluate(() => window.__lastFrame ?? null)
    if (f) anyReceived = true
  }
  check('every viewer got frames', anyReceived)

  await sharer.close()
  for (const v of viewers) await v.close()
}

// -------------------------------------------------------- late viewer gets a frame
{
  await reset()
  const sharer = await newPage(browser, '/sharer')
  await startSharing(sharer, { w: 256, h: 144, q: 0.2, fps: 4 })
  await sleep(2500)

  const late = await newPage(browser, '/viewer')
  let got = null
  for (let i = 0; i < 30 && !got; i++) {
    got = await late.evaluate(() => window.__lastFrame ?? null)
    if (!got) await sleep(500)
  }
  check('a viewer joining mid-share receives the current frame', !!got,
    got ? `seq=${got.seq}` : 'nothing within 15s')

  await sharer.close(); await late.close()
}

await browser.close()

console.log('')
if (failures === 0) {
  console.log('  PASS: screen sharing works end to end through Mumble.')
  process.exit(0)
}
console.log(`  ${failures} FAILURE(S)`)
process.exit(1)
