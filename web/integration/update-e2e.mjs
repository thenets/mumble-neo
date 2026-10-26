/**
 * The web client updates itself when the server comes back with a new build.
 *
 * The suite builds the client twice, A and B (VITE_UI_TAG=a / b: a constant
 * in the bundle, so the build ids differ the way two releases' do), and
 * restarts the server between them with -web-dir (same port, same data
 * directory). Nobody clicks anything to update. Then:
 *
 *   1. In a call (one browser on QUIC, one on the WebSocket relay, in a
 *      channel of their own), the server restarts on B: both pages reload by
 *      themselves (a marker on window is gone), join again into the same
 *      channel on the same transport, run build b (debug hook ui.tag), and
 *      say "Updated to the latest version".
 *   2. A tab sitting on the join form while the server goes to A updates on
 *      its next visibility check, and to B again on a pageshow from the
 *      bfcache; it stays on the join form.
 *   3. In a live call the server announces a newer build (the info is
 *      rewritten by a route): the page does not cut the call while someone
 *      talks ("Update ready" notice), reloads once the channel is quiet,
 *      joins again; the reload did not bring the announced build (it does not
 *      exist), so the loop guard holds: a Reload button, no reload loop, and
 *      the button reloads once and joins again.
 *   4. A proxy keeps serving the old index.html (a route answers every page
 *      load with build A's index and assets while the server serves B): one
 *      reload, then the Reload button and no more reloads, and joining still
 *      works.
 *
 * Needs run.sh's server control (E2E_SERVER_CTL) and the web toolchain.
 * Usage: E2E_TARGET=update-e2e.mjs web/integration/run.sh   (make e2e-update)
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fillJoin, Harness, parseArgs, RUN, serverCtl, sleep } from './harness.mjs'

const args = { ...parseArgs(), voices: ['alice'] }
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..')
const UPDATED = 'Updated to the latest version'

/** vite build into `outDir` with VITE_UI_TAG=tag; resolves with the build id. */
async function build(tag, outDir) {
  const child = spawn(join(WEB, 'node_modules/.bin/vite'), ['build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: WEB,
    env: { ...process.env, VITE_UI_TAG: tag },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const status = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  if (status !== 0) throw new Error(`vite build (${tag}) failed`)
  return JSON.parse(readFileSync(join(outDir, 'ui-build.json'), 'utf8')).id
}

const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.html': 'text/html', '.json': 'application/json', '.map': 'application/json' }

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: update-e2e needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const dir = mkdtempSync(join(tmpdir(), 'mumble-neo-update-'))
  const distA = join(dir, 'a')
  const distB = join(dir, 'b')
  try {
    console.log('  building the client twice (A and B), side by side')
    const [idA, idB] = await Promise.all([build('a', distA), build('b', distB)])
    h.check('the two builds have different ids', idA !== idB, `A=${idA} B=${idB}`)

    const serverUi = async () => {
      // Node's fetch keeps sockets alive: one opened before a restart is dead
      // after it, and the first request on it fails ("other side closed").
      // Retry, which opens a fresh one.
      for (let i = 0; ; i++) {
        try {
          const r = await fetch(new URL('api/v1/info', h.url))
          return (await r.json()).ui ?? null
        } catch (err) {
          if (i >= 2) throw err
          await sleep(100)
        }
      }
    }
    const serve = async (dist, id, label) => {
      ctl('restart', '-web-dir', dist)
      const got = await serverUi()
      h.check(`the server now serves ${label}`, got === id, `info.ui=${got}`)
    }
    await serve(distA, idA, 'A')

    const navs = new Map()
    const track = (p) => {
      navs.set(p, 0)
      p.page.on('load', () => navs.set(p, navs.get(p) + 1))
    }
    const mark = (p) => p.page.evaluate(() => (window.__neoMarker = 'before'))
    const marked = (p) => p.page.evaluate(() => window.__neoMarker === 'before').catch(() => false)
    const ui = (p) => p.page.evaluate(() => window.__mumbleNeo?.ui ?? null).catch(() => null)
    const me = (p) =>
      p.page.evaluate((name) => (window.mumbleNeo?.getUsers() ?? []).find((u) => u.name === name) ?? null, p.name).catch(() => null)
    const until = async (f, within = 15000, every = 200) => {
      const deadline = Date.now() + within
      for (;;) {
        const v = await f().catch(() => null)
        if (v) return v
        if (Date.now() > deadline) return null
        await sleep(every)
      }
    }
    /** Reloaded to build tag, connected, in channel (when given), on transport (when given). */
    const backOn = (p, tag, { channel, transport, within = 45000 } = {}) =>
      until(async () => {
        const hook = await p.page.evaluate(() => window.__mumbleNeo ?? null)
        if (hook?.ui?.tag !== tag || hook.phase !== 'connected') return null
        if (transport && hook.stats?.transport !== transport) return null
        const u = await me(p)
        if (channel !== undefined && u?.channel !== channel) return null
        return { hook, user: u }
      }, within)
    const toastSeen = (p, within = 45000) =>
      p.page
        .locator('[data-toast]', { hasText: UPDATED })
        .first()
        .waitFor({ timeout: within })
        .then(() => true)
        .catch(() => false)
    const cleanUrl = (p) => !new URL(p.page.url()).searchParams.has('_ui')
    const visible = (p) => p.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))

    // ─── 1. a call survives the server moving to B ──────────────────────────
    console.log('\n  1. in a call, the server restarts with a new build')
    const a = await h.join({ name: `upq${RUN}`, adminToken: TOKEN || undefined })
    await h.connected(a)
    let channel = 0
    if (TOKEN) {
      await a.page.locator('[data-channel-id="0"] > .channel-row').first().click({ button: 'right' })
      await a.page.locator('[data-context-menu] [role=menuitem]', { hasText: 'Create subchannel' }).first().click()
      const dlg = a.page.locator('[role=dialog]').last()
      await dlg.locator('input.dlg-input').first().fill(`Updates ${RUN}`)
      await dlg.locator('button', { hasText: /^Create$/ }).click()
      const row = a.page.locator('[data-channel-id]', { has: a.page.locator('.channel-name', { hasText: `Updates ${RUN}` }) }).last()
      await row.waitFor({ timeout: 10000 }).catch(() => undefined)
      channel = Number(await row.getAttribute('data-channel-id').catch(() => NaN))
    }
    h.check('a channel to be in', Number.isFinite(channel) && channel > 0, `channel ${channel}`)

    const b = await h.open({ name: `upr${RUN}` })
    await b.page.goto(`${h.url}?transport=relay`, { waitUntil: 'domcontentloaded' })
    await b.page.waitForSelector('#display-name', { timeout: h.timeout })
    await fillJoin(b.page, { name: b.name })
    await b.page.click('button[type=submit]')
    await b.page.waitForSelector('.workspace', { timeout: h.timeout })
    await h.connected(b)
    const enter = async (p) => {
      await p.page.locator(`[data-channel-id="${channel}"] > .channel-row button.channel`).click()
      return until(async () => (await me(p))?.channel === channel, 8000)
    }
    if (channel > 0) for (const p of [a, b]) h.check(`${p.name} enters the channel`, Boolean(await enter(p)))
    h.check(`${b.name} is on the relay`, Boolean(await until(async () => (await b.hook())?.stats?.transport === 'relay', 10000)))
    for (const p of [a, b]) {
      const u = await ui(p)
      h.check(`${p.name} runs build A and sees the server's id`, u?.tag === 'a' && u.page === idA && u.server === idA, JSON.stringify(u))
      await mark(p)
      track(p)
    }

    const toasts = [a, b].map((p) => toastSeen(p))
    const t0 = Date.now()
    await serve(distB, idB, 'B')
    for (const [i, [p, transport]] of [[a, 'quic'], [b, 'relay']].entries()) {
      const back = await backOn(p, 'b', { channel: channel > 0 ? channel : undefined, transport })
      h.check(`${p.name} reloaded by itself into build B, connected, in the same channel, on ${transport}`, Boolean(back),
        back ? `${((Date.now() - t0) / 1000).toFixed(1)} s; channel ${back.user?.channel}; ui ${JSON.stringify(back.hook.ui)}` : JSON.stringify(await p.hook().catch(() => null))?.slice(0, 300))
      h.check(`${p.name}'s page really reloaded`, !(await marked(p)))
      h.check(`${p.name} reloaded once`, navs.get(p) === 1, `${navs.get(p)} loads`)
      h.check(`${p.name}'s debug hook shows the new build on both sides`, back?.hook.ui?.page === idB && back?.hook.ui?.server === idB)
      h.check(`${p.name} said "${UPDATED}"`, await toasts[i])
      h.check(`${p.name}'s address bar has no update parameter`, cleanUrl(p), p.page.url())
    }
    h.check(`${b.name} kept ?transport=relay`, new URL(b.page.url()).searchParams.get('transport') === 'relay')
    await a.close()
    await b.close()

    // ─── 2. a tab on the join form ──────────────────────────────────────────
    console.log('\n  2. a tab on the join form')
    const c = await h.open({ name: `upj${RUN}` })
    await mark(c)
    track(c)
    await serve(distA, idA, 'A')
    await sleep(1500)
    h.check(`${c.name} does nothing before a check`, (await ui(c))?.tag === 'b' && (await marked(c)))
    const cToast = toastSeen(c, 20000)
    await visible(c)
    const toA = await until(async () => (await ui(c))?.tag === 'a' && (await ui(c)).server === idA, 20000)
    h.check(`${c.name} updated to A when the tab became visible`, Boolean(toA))
    h.check(`${c.name} said "${UPDATED}"`, await cToast)
    h.check(`${c.name} is still on the join form`, await c.page.locator('#display-name').isVisible().catch(() => false))
    h.check(`${c.name}'s address bar has no update parameter`, cleanUrl(c), c.page.url())

    await serve(distB, idB, 'B')
    await c.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    const toB = await until(async () => (await ui(c))?.tag === 'b', 20000)
    h.check(`${c.name} updated to B on a pageshow from the bfcache`, Boolean(toB))
    h.check(`${c.name} reloaded exactly twice (no extra reloads)`, navs.get(c) === 2, `${navs.get(c)} reloads`)
    await c.close()

    // ─── 3. a live call waits for a quiet moment; the loop guard ────────────
    console.log('\n  3. a newer build is announced while you talk')
    const d = await h.join({ name: `upw${RUN}`, voice: 'alice' })
    await h.connected(d)
    if (channel > 0) h.check(`${d.name} enters the channel`, Boolean(await enter(d)))
    const talking = await until(() => d.page.locator('.tree-user.is-self.is-speaking').count(), 10000, 50)
    h.check(`${d.name} is talking`, Boolean(talking))
    const FUTURE = 'feedfacecafe'
    await d.context.route('**/api/v1/info', async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      await route.fulfill({ response: res, json: { ...body, ui: FUTURE } })
    })
    await mark(d)
    track(d)
    await visible(d)
    const waiting = await d.page.locator('.update-notice[data-update="wait"]').waitFor({ timeout: 10000 }).then(() => true).catch(() => false)
    h.check(`${d.name} shows "Update ready" and keeps the call`, waiting && (await marked(d)) && (await d.hook())?.phase === 'connected')
    await sleep(3000)
    h.check(`${d.name} does not reload while talking`, await marked(d))
    await h.setMuted(d, true)
    const t1 = Date.now()
    const reloaded = await until(async () => !(await marked(d)), 20000)
    h.check(`${d.name} reloads once the channel is quiet`, Boolean(reloaded), reloaded ? `${((Date.now() - t1) / 1000).toFixed(1)} s after muting` : '')
    const dBack = await backOn(d, 'b', { channel: channel > 0 ? channel : undefined })
    h.check(`${d.name} joined again, in the same channel`, Boolean(dBack))
    const offer = d.page.locator('.update-notice[data-update="offer"]')
    h.check(`${d.name} offers a Reload button (the announced build did not arrive)`, await offer.waitFor({ timeout: 10000 }).then(() => true).catch(() => false))
    await sleep(6000)
    h.check(`${d.name} does not reload again by itself`, navs.get(d) === 1, `${navs.get(d)} reloads`)
    await mark(d)
    await offer.locator('button', { hasText: 'Reload' }).click()
    const again = await until(async () => !(await marked(d)), 15000)
    h.check(`the button reloads`, Boolean(again))
    h.check(`…and ${d.name} joins again`, Boolean(await backOn(d, 'b', { channel: channel > 0 ? channel : undefined })))
    await sleep(4000)
    h.check(`…once`, navs.get(d) === 2, `${navs.get(d)} reloads`)
    h.check(`${d.name} still offers the Reload button`, await offer.isVisible().catch(() => false))
    await d.close()

    // ─── 4. a proxy serving the old index.html ──────────────────────────────
    console.log('\n  4. a stale index.html (a cache keeps serving build A)')
    let eLoads = 0
    const e = await h.open({
      name: `ups${RUN}`,
      beforeGoto: async (page) => {
        page.on('load', () => eLoads++)
        await page.context().route(
          (url) => url.origin === new URL(h.url).origin && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/neo/'),
          async (route) => {
            const path = new URL(route.request().url()).pathname
            const file = path === '/' || extname(path) === '' ? join(distA, 'index.html') : join(distA, path)
            if (!existsSync(file)) return route.continue()
            await route.fulfill({ status: 200, headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }, body: readFileSync(file) })
          },
        )
      },
    })
    const eOffer = e.page.locator('.update-notice[data-update="offer"]')
    h.check(`${e.name} offers the Reload button`, await eOffer.waitFor({ timeout: 15000 }).then(() => true).catch(() => false))
    const eUi = await ui(e)
    h.check(`${e.name} still runs A against a server on B`, eUi?.tag === 'a' && eUi.server === idB, JSON.stringify(eUi))
    await sleep(6000)
    h.check(`${e.name} reloaded once, not in a loop`, eLoads === 2, `${eLoads} loads`)
    await fillJoin(e.page, { name: e.name })
    await e.page.click('button[type=submit]')
    h.check(`${e.name} can still join`, await h.connected(e, 20000))
    h.check(`…and does not reload for it`, eLoads === 2, `${eLoads} loads`)
    await e.close()

    // A page that reloads itself while RNNoise is still loading cuts its
    // streaming compile short; the loader says so and falls back (seen when
    // the machine is busy, e.g. suites side by side in make gate).
    const errs = h.pageErrors(/WebTransport|connection|closed|session|stream|reset|timed out|abort|404|Failed to load|ERR_ABORTED|falling back to ArrayBuffer instantiation/i)
    for (const x of errs.slice(0, 8)) console.log(`   ! ${x}`)
    h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  await h.finish('the client updated itself in a call, on the join form and on the relay, and never looped.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
