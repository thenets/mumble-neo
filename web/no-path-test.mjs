/**
 * A browser that gathers no ICE candidate must be told why.
 *
 * Regression: under Brave's "disable non-proxied UDP" WebRTC policy, against a
 * gateway with no TURN relay, the page said only "voice connection lost:
 * webrtc: ice state failed" (after ~30 s), next to a tile reading "connected",
 * and nobody could hear anyone. The page must instead say, promptly, that the
 * browser offered no network path and point at the setting.
 *
 * Usage (a gateway WITHOUT -turn-url, and a murmur):
 *   node no-path-test.mjs [--url http://127.0.0.1:8080]
 */
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const i = args.indexOf('--url')
const URL = i >= 0 ? args[i + 1] : 'http://127.0.0.1:8080'

const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ],
})
let failed = false
try {
  const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  await page.fill('#display-name', `np${Date.now().toString(36).slice(-4)}`)
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 30000 })

  // Well under ICE's ~30 s failure timeout: the answer must come from the
  // missing candidates themselves, not from waiting for ICE to give up.
  const text = await page
    .waitForFunction(() => /no network path/i.test(document.body.innerText) && document.body.innerText, null, { timeout: 12000 })
    .then((h) => h.jsonValue())
    .catch(() => null)
  if (text) {
    console.log('  ok    page explains that the browser offered no network path')
  } else {
    const banner = await page.locator('[role=alert], .banner').allInnerTexts().catch(() => [])
    console.log(`  FAIL  no "no network path" explanation within 12s; banner: ${JSON.stringify(banner)}`)
    failed = true
  }
} finally {
  await browser.close()
}
console.log(failed ? '\nFAIL' : '\nPASS')
process.exit(failed ? 1 : 0)
