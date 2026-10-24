/**
 * Browsers that cannot run the client are told so, precisely.
 *
 *   1. No WebTransport and no WebSocket (deleted by an init script before the
 *      app loads): the app shows the .unsupported screen naming them, and no
 *      join form that could only fail.
 *   2. No WebTransport but WebSocket: not a blocker any more (the client
 *      connects over the WebSocket relay), so the join form is offered.
 *   3. No AudioEncoder (no Opus encoder): the app still joins, listen-only,
 *      and says so with the .listen-only banner.
 *
 * Usage:
 *   node unsupported-test.mjs [--url https://host:port/]
 *   E2E_TARGET=../unsupported-test.mjs integration/run.sh   (make test-unsupported)
 */
import { Harness, parseArgs, RUN } from './integration/harness.mjs'

const args = parseArgs()

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  console.log(`unsupported-browser test against ${h.url}`)

  const { chromium } = await import('playwright')

  console.log('\n  no WebTransport, no WebSocket')
  {
    const browser = await chromium.launch({ args: ['--no-sandbox'] })
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
    const page = await ctx.newPage()
    await page.addInitScript(() => {
      delete window.WebTransport
      delete window.WebSocket
    })
    await page.goto(h.url, { waitUntil: 'domcontentloaded' })
    const shown = await page.waitForSelector('.unsupported', { timeout: 15000 }).then(() => true).catch(() => false)
    h.check('the unsupported screen is shown', shown)
    const text = shown ? await page.innerText('.unsupported-list').catch(() => '') : ''
    h.check('it lists WebTransport or WebSocket as missing', /WebTransport or WebSocket/.test(text), text.replace(/\s+/g, ' '))
    h.check('no join form is offered', (await page.locator('#display-name').count()) === 0)
    await browser.close()
  }

  console.log('\n  no WebTransport, WebSocket present (the relay will do)')
  {
    const browser = await chromium.launch({ args: ['--no-sandbox'] })
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
    const page = await ctx.newPage()
    await page.addInitScript(() => {
      delete window.WebTransport
    })
    await page.goto(h.url, { waitUntil: 'domcontentloaded' })
    const form = await page.waitForSelector('#display-name', { timeout: 15000 }).then(() => true).catch(() => false)
    h.check('the join form is offered', form)
    h.check('no unsupported screen', (await page.locator('.unsupported').count()) === 0)
    await browser.close()
  }

  console.log('\n  no Opus encoder')
  {
    const p = await h.open({
      name: 'listener',
      beforeGoto: (page) =>
        page.addInitScript(() => {
          delete window.AudioEncoder
        }),
    })
    await p.page.fill('#display-name', `listen${RUN}`)
    await p.page.click('button[type=submit]')
    const joined = await p.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => true).catch(() => false)
    h.check('it still joins', joined)
    const banner = await p.page.waitForSelector('.listen-only', { timeout: 10000 }).then((e) => e.innerText()).catch(() => '')
    h.check('the listen-only banner explains why nobody will hear you', /listen only/i.test(banner), banner.replace(/\s+/g, ' ').slice(0, 80))
    const tile = await p.page.locator('.user-tile-sub').innerText().catch(() => '')
    h.check('the voice bar says listen only', /^listen only · /i.test(tile.trim()), tile.replace(/\s+/g, ' '))
  }

  await h.finish('unsupported browsers are told what is missing.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
