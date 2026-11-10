// A Chromium peer for the WKWebView compatibility test (COMPAT.md): joins URL
// with the integration suites' "alice" voice, optionally shares a canvas
// (SHARE=send) or watches the first share (SHARE=watch), and prints its debug
// hook every 5 s for SECONDS. Run from the repo root: node desktop-tauri/compat/peer.mjs
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '../../web/node_modules/playwright/index.mjs'
import { writeVoices } from '../../web/integration/wav.mjs'
import { BASE_ARGS } from '../../web/integration/harness.mjs'

const URL_ = process.env.URL || 'http://localhost:20081/?address=http://localhost:20081'
const SECONDS = Number(process.env.SECONDS || 40)
const dir = mkdtempSync(join(tmpdir(), 'compat-'))
const voices = writeVoices(dir, ['alice'])
const browser = await chromium.launch({ args: [...BASE_ARGS, `--use-file-for-fake-audio-capture=${voices.alice}`] })
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } })
const page = await ctx.newPage()
page.on('console', (m) => console.log('[chromium console]', m.type(), m.text()))
await page.goto(URL_)
await page.waitForSelector('#display-name')
await page.fill('#display-name', process.env.NAME || 'chromium')
await page.locator('form button[type=submit]').first().click()
await page.waitForFunction(() => window.__mumbleNeo?.phase === 'connected', null, { timeout: 15000 })
if (process.env.SHARE === 'watch') {
  await page.locator('.members button.live-badge').first().click({ timeout: 20000 })
  console.log('clicked watch')
} else if (process.env.SHARE === 'send') {
  await page.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 1280
    c.height = 720
    const g = c.getContext('2d')
    let n = 0
    const draw = () => {
      const f = (col, x, y, w, h) => ((g.fillStyle = col), g.fillRect(x, y, w, h))
      f('rgb(230,30,30)', 0, 0, 640, 360)
      f('rgb(30,200,30)', 640, 0, 640, 360)
      f('rgb(30,30,230)', 0, 360, 640, 360)
      f('rgb(230,220,30)', 640, 360, 640, 360)
      f('rgb(255,255,255)', ((n++ * 12) % 1360) - 80, 300, 80, 120)
    }
    draw()
    setInterval(draw, 33)
    window.__mumbleNeo.share.setDisplaySource(c, { fps: 30, audio: true, toneHz: 1000 })
  })
  await page.locator('[data-share-toggle]').click()
  await page.locator('.share-panel [data-share-primary]').click()
  console.log('clicked share')
}
const t0 = Date.now()
while (Date.now() - t0 < SECONDS * 1000) {
  await page.waitForTimeout(5000)
  const h = await page.evaluate(() => window.__mumbleNeo)
  const s = h?.stats
  console.log(
    JSON.stringify({ phase: h?.phase, transport: s?.transport, sent: s?.datagramsSent, recv: s?.datagramsRecv, enc: s?.framesEncoded, gate: s?.gateOpen, inDb: s?.inputDb, speakers: h?.speakers, share: process.env.SHARE && JSON.parse(JSON.stringify({ local: h?.share?.local, incoming: h?.share?.incoming, out: h?.share?.outgoing && { fps: h.share.outgoing.fps, w: h.share.outgoing.width, enc: h.share.outgoing.framesEncoded } })), e2ee: s?.e2ee && { verified: s.e2ee.peersVerified, opened: s.e2ee.framesOpened, failed: s.e2ee.authFailed } }),
  )
}
await page.screenshot({ path: process.env.SHOT || join(dir, 'chromium.png') })
await browser.close()
