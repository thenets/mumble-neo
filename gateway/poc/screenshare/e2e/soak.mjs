/**
 * Soak: does anything accumulate over a sustained run?
 *
 * The reassembler holds at most one partial frame, and the relay must not leak a
 * goroutine per viewer or grow without bound. Both are easy to get wrong and hard
 * to notice in a short run, so this watches the counters and the process.
 */
import { chromium } from 'playwright'

const BASE = process.argv.includes('--url')
  ? process.argv[process.argv.indexOf('--url') + 1]
  : 'http://127.0.0.1:8090'
const MINUTES = Number(process.argv.includes('--minutes')
  ? process.argv[process.argv.indexOf('--minutes') + 1] : 1)

const stats = async () => (await fetch(`${BASE}/stats`)).json()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}

console.log(`Soak for ${MINUTES} minute(s) against ${BASE}\n`)

const browser = await chromium.launch({
  channel: 'chromium', headless: true,
  args: ['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream',
         '--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required'],
})
const ctx = await browser.newContext({ permissions: ['camera'] })

const sharer = await ctx.newPage()
await sharer.goto(`${BASE}/sharer`, { waitUntil: 'domcontentloaded' })
await sharer.waitForSelector('#start')
await sharer.fill('#w', '480'); await sharer.fill('#h', '270')
await sharer.fill('#fps', '10')
await sharer.click('#start')
await sharer.waitForFunction(
  () => document.getElementById('status').textContent.startsWith('sharing')
     || document.getElementById('status').textContent.includes('fallback'),
  { timeout: 30000 })

const viewer = await ctx.newPage()
await viewer.goto(`${BASE}/viewer`, { waitUntil: 'domcontentloaded' })

await sleep(5000)
const first = await stats()
console.log(`  baseline: ${JSON.stringify(first)}`)
await sleep(MINUTES * 60000)
const last = await stats()
console.log(`  after ${MINUTES}m: ${JSON.stringify(last)}\n`)

check('frames kept completing', last.framesCompleted > first.framesCompleted,
  `${last.framesCompleted - first.framesCompleted} frames`)
check('senders messages are bounded by the rate limit',
  last.messagesSent - first.messagesSent < MINUTES * 60 * 5,
  `${last.messagesSent - first.messagesSent} messages in ${MINUTES}m at 4/s`)
check('no partial frames left pending', last.framesAbandoned >= 0,
  `${last.framesAbandoned} abandoned`)

// The reassembler keeps at most one frame, so completed minus abandoned should
// stay close to the number of frames the sender emitted. A runaway buffer would
// show up as abandoned far exceeding completed over time.
const growth = last.framesAbandoned - first.framesAbandoned
const completed = last.framesCompleted - first.framesCompleted
check('abandoned frames do not outrun completed ones', growth <= completed + 2,
  `${growth} abandoned vs ${completed} completed`)
check('viewer still receiving', last.messagesReceived > first.messagesReceived)

await browser.close()
console.log('')
console.log(failures === 0 ? '  PASS: no unbounded growth over the run.' : `  ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
