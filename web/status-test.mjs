/**
 * The connection line under your name in the bottom bar.
 *
 * Regression: it read "connecting… · connecting…" forever, even with media
 * flowing, because App only handed the tile its stats while the diagnostics
 * panel was open and the tile renders "no stats" as "connecting…". Once the
 * page HAS stats, the line must say what they say: "connected" or "not
 * connected", never "connecting…", and it must not repeat a one-part label
 * as "connecting… · connecting…". That holds whether or not ICE succeeds on
 * the machine running the test, so this does not depend on the network.
 *
 * Usage (needs a gateway and a murmur running):
 *   [MUMBLE_PASSWORD=...] node status-test.mjs [--url http://127.0.0.1:8080]
 */
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const URL = flag('url', 'http://127.0.0.1:8080')
// For a server behind a password; from the environment, never a flag.
const SERVER_PASSWORD = process.env.MUMBLE_PASSWORD ?? ''

const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    ...(URL.startsWith('https://') ? ['--ignore-certificate-errors'] : []),
  ],
})

let failures = 0
try {
  const ctx = await browser.newContext({
    permissions: ['microphone'],
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
  })
  const page = await ctx.newPage()
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  if (SERVER_PASSWORD) await page.fill('#server-password', SERVER_PASSWORD)
  await page.fill('#display-name', `st${Date.now().toString(36).slice(-4)}`)
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 30000 })

  // The tile polls every 2 s; wait until the page has actually received stats.
  await page.waitForFunction(() => window.__mumbleNeo?.stats != null, null, { timeout: 15000 })
  // One more poll so the tile has had a chance to render what arrived.
  await page.waitForTimeout(2500)

  const stats = await page.evaluate(() => window.__mumbleNeo.stats)
  const line = (await page.locator('.user-tile-sub').innerText()).trim()
  const want = stats.connected ? /^connected/ : /^not connected/

  console.log(`  stats.connected=${stats.connected}, tile reads: ${JSON.stringify(line)}`)
  if (/connecting/.test(line) || !want.test(line)) {
    console.log(`  FAIL  connection line does not reflect stats (want ${want})`)
    failures++
  } else {
    console.log('  ok    connection line reflects stats')
  }
  // The tile splits "connected · 12ms to server" to drop the first word when
  // narrow; a one-part label must not come out as "connected · connected".
  if (/^(.+) · \1$/.test(line)) {
    console.log(`  FAIL  connection line repeats itself`)
    failures++
  } else {
    console.log('  ok    connection line does not repeat itself')
  }
} finally {
  await browser.close()
}

if (failures) {
  console.log(`\nFAIL: ${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nPASS')
