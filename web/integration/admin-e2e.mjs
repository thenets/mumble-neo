/**
 * The admin path, end to end through the real dialogs.
 *
 *   1. A joins presenting the admin bootstrap token (E2E_ADMIN_TOKEN, from
 *      the server log; the join form's advanced field) and becomes admin.
 *   2. A creates a channel from the channel tree's context menu.
 *   3. A opens its ACL editor and adds: @all deny Enter, @admin allow Enter.
 *   4. B (an ordinary guest) tries to enter it and is refused with a toast;
 *      A can still enter it.
 *   5. A kicks B: B is back on the join screen with a "kicked" error.
 *   6. B rejoins; A bans B: B sees it, and a rejoin is refused as banned.
 *   7. A opens the ban list, removes the ban and saves: B can join again.
 *
 * A step whose failure comes with an "unimplemented" answer from the server is
 * reported as an expected failure (the server feature has not landed), so the
 * rest stays green; anything else fails the run.
 *
 * Usage: E2E_TARGET=admin-e2e.mjs web/integration/run.sh   (make e2e-admin)
 */
import { Harness, fillJoin, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''

/** Records every toast the page shows into window.__toasts. */
const recordToasts = (page) =>
  page.addInitScript(() => {
    window.__toasts = []
    const seen = new WeakSet()
    new MutationObserver(() => {
      for (const t of document.querySelectorAll('[data-toast]')) {
        if (seen.has(t)) continue
        seen.add(t)
        window.__toasts.push({ kind: `is-${t.dataset.toast}`, text: t.querySelector('.conv-toast__text')?.textContent ?? t.textContent ?? '' })
      }
    }).observe(document, { childList: true, subtree: true })
  })

const toasts = (p) => p.page.evaluate(() => window.__toasts ?? [])

/** Poll `read` until `ok(value)` holds or `ms` pass; returns the last value. */
async function until(read, ok, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await read()
    if (ok(v) || Date.now() > deadline) return v
    await sleep(100)
  }
}
const UNIMPLEMENTED = /unimplemented|not implemented/i

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  if (!TOKEN) {
    console.error('SKIP: no E2E_ADMIN_TOKEN; run admin-e2e through web/integration/run.sh (it reads the token from the server log)')
    process.exit(2)
  }
  console.log(`admin test against ${h.url}`)

  /**
   * Run one step. Returns true when it passed. A failure whose page showed an
   * "unimplemented" toast is an expected failure.
   */
  const step = async (label, peer, fn) => {
    const before = (await toasts(peer)).length
    let ok = false
    let detail = ''
    try {
      const r = await fn()
      ok = r === undefined ? true : Boolean(r.ok ?? r)
      detail = r?.detail ?? ''
    } catch (err) {
      detail = String(err.message ?? err).split('\n')[0]
    }
    if (ok) return h.check(label, true, detail)
    if (process.env.E2E_SHOTS) {
      const file = `${process.env.E2E_SHOTS}/${label.replace(/\W+/g, '-')}.png`
      await peer.page.screenshot({ path: file, fullPage: true }).catch(() => {})
    }
    const later = (await toasts(peer)).slice(before).map((t) => t.text)
    // A dialog that failed to load says so inside itself, not in a toast.
    const dialogText = (await peer.page.locator('[role=dialog]').allInnerTexts().catch(() => [])).join(' ').replace(/\s+/g, ' ')
    await closeDialogs()
    const unimpl = [...later, dialogText].find((t) => UNIMPLEMENTED.test(t))
    if (unimpl) {
      const why = unimpl.match(/[^.]*(unimplemented|not implemented)[^.]*/i)?.[0]?.trim() ?? unimpl.trim()
      return h.expectFail(label, false, `server answered "${why}" (TODO: remove once the server implements it)`, detail)
    }
    return h.check(label, false, [detail, ...later, dialogText && `dialog: ${dialogText.slice(0, 160)}`].filter(Boolean).join(' | '))
  }

  /** Close every open dialog and menu, so one failed step does not block the next. */
  const closeDialogs = async () => {
    for (const p of h.peers) {
      for (let i = 0; i < 3 && (await p.page.locator('[role=dialog], [data-context-menu]').count()); i++) {
        await p.page.keyboard.press('Escape')
        await sleep(200)
      }
    }
  }

  const menuItem = (p, text) => p.page.locator('[data-context-menu] [role=menuitem]', { hasText: text }).first()
  const openMenu = async (p, locator) => {
    await locator.click({ button: 'right' })
    await p.page.waitForSelector('[data-context-menu]', { timeout: 5000 })
  }
  const channelRow = (p, id) => p.page.locator(`[data-channel-id="${id}"] > .channel-row`).first()
  const dialog = (p) => p.page.locator('[role=dialog]').last()
  /** The line under your name in the voice bar, once it reads `want` (the role arrives with the permissions). */
  const footerLine = async (p, want) => {
    await p.page
      .waitForFunction((w) => document.querySelector('.user-tile-sub')?.textContent?.trim() === w, want, { timeout: 10000 })
      .catch(() => undefined)
    return ((await p.page.locator('.user-tile-sub').first().textContent().catch(() => '')) ?? '').trim()
  }
  const hereName = async (p) => ((await p.page.locator('[aria-current=location] .channel-name').first().textContent().catch(() => '')) ?? '').trim()
  const userByName = (p, name) => p.page.evaluate((n) => window.mumbleNeo?.getUsers().find((u) => u.name === n) ?? null, name)

  // 1.
  console.log('\n  the bootstrap token makes A admin')
  const adminName = `admin${RUN}`
  const a = await h.join({ name: adminName, adminToken: TOKEN, beforeGoto: recordToasts })
  let adminOk = await step('A joined with the bootstrap token and is registered', a, async () => {
    const me = await until(() => userByName(a, adminName), (u) => u?.userId !== undefined, 3000)
    return { ok: me?.userId !== undefined, detail: `userId=${me?.userId}` }
  })
  adminOk = (await step('A is offered the admin items (Ban list on the root channel)', a, async () => {
    await openMenu(a, channelRow(a, 0))
    const ban = await menuItem(a, 'Ban list').count()
    await a.page.keyboard.press('Escape')
    return { ok: ban === 1 }
  })) && adminOk
  {
    const want = `Admin · ${await hereName(a)}`
    const got = await footerLine(a, want)
    h.check('A\'s voice bar reads "Admin · <channel>"', got === want, `${JSON.stringify(got)} vs ${JSON.stringify(want)}`)
  }

  // 2.
  console.log('\n  A creates a channel')
  const chName = `Locked ${RUN}`
  let channelId = null
  await step('A creates a channel from the context menu', a, async () => {
    await openMenu(a, channelRow(a, 0))
    await menuItem(a, 'Create subchannel').click()
    await dialog(a).locator('input.dlg-input').first().fill(chName)
    await dialog(a).locator('button', { hasText: /^Create$/ }).click()
    const row = a.page.locator('[data-channel-id]', { has: a.page.locator('.channel-name', { hasText: chName }) }).last()
    await row.waitFor({ timeout: 10000 })
    channelId = Number(await row.getAttribute('data-channel-id'))
    return { ok: Number.isFinite(channelId) && channelId > 0, detail: `channel ${channelId}` }
  })

  // 3.
  console.log('\n  A restricts it with the ACL editor')
  let aclOk = false
  if (channelId) {
    aclOk = await step('A denies Enter to @all and allows it to @admin', a, async () => {
      await openMenu(a, channelRow(a, channelId))
      await menuItem(a, 'Access control').click()
      const d = dialog(a)
      // Both tab panels (entries, groups) are in the DOM with their own Add
      // button; the groups panel is hidden. Use the visible one.
      const add = d.locator('[role=tabpanel]:not([hidden])').locator('button', { hasText: /^Add$/ })
      await add.waitFor({ timeout: 10000 })
      // Entry 1: @all (the default target) deny Enter.
      await add.click()
      await d.locator('input[aria-label="Deny Enter"]').check()
      // Entry 2: @admin allow Enter (later entries win).
      await add.click()
      await d.locator('.acl-entry-editor input[list]').fill('admin')
      await d.locator('input[aria-label="Allow Enter"]').check()
      await d.locator('button', { hasText: /^Save$/ }).click()
      await d.waitFor({ state: 'detached', timeout: 10000 })
      return true
    })
  }

  // 4.
  console.log('\n  B is refused, A is not')
  const guestName = `guest${RUN}`
  const b = await h.join({ name: guestName, beforeGoto: recordToasts })
  if (channelId && !aclOk) {
    h.expectFail('B is refused entering the channel, with a toast', false, 'skipped: the ACL step did not pass')
  } else if (channelId) {
    await step('B is refused entering the channel, with a toast', b, async () => {
      const before = (await toasts(b)).length
      await b.page.locator(`[data-channel-id="${channelId}"] > .channel-row button.channel`).click()
      // The refusal's toast ends the attempt; then B must not be in the channel.
      const denial = (x) => /denied|permission|not allowed|cannot/i.test(x.text)
      await until(() => toasts(b), (all) => all.slice(before).some(denial), 5000)
      const me = await userByName(b, guestName)
      const t = (await toasts(b)).slice(before).map((x) => x.text)
      const denied = t.find((x) => /denied|permission|not allowed|cannot/i.test(x))
      return { ok: me?.channel !== channelId && Boolean(denied), detail: `B in channel ${me?.channel}; toasts: ${JSON.stringify(t)}` }
    })
    await step('A can still enter it', a, async () => {
      await a.page.locator(`[data-channel-id="${channelId}"] > .channel-row button.channel`).click()
      const me = await until(() => userByName(a, adminName), (u) => u?.channel === channelId, 5000)
      return { ok: me?.channel === channelId, detail: `A in channel ${me?.channel}` }
    })
    const got = await footerLine(a, `Admin · ${chName}`)
    h.check('A\'s voice bar follows A into the new channel', got === `Admin · ${chName}`, JSON.stringify(got))
  }
  {
    const want = await hereName(b)
    const got = await footerLine(b, want)
    h.check('B\'s voice bar names B\'s channel and no role', want !== '' && got === want, `${JSON.stringify(got)} vs ${JSON.stringify(want)}`)
  }

  // 5.
  console.log('\n  A kicks B')
  /** A opens the kick (or ban) dialog on B from the tree and confirms. */
  const kickOrBan = async (ban) => {
    const target = await userByName(a, guestName)
    if (!target) throw new Error(`${guestName} is not connected`)
    await openMenu(a, a.page.locator(`.tree-user[data-session="${target.session}"]`).first())
    await menuItem(a, ban ? 'Ban…' : 'Kick…').click()
    await dialog(a).locator('textarea').fill(ban ? 'banned by the e2e test' : 'kicked by the e2e test')
    await dialog(a).locator('button.is-danger').click()
  }
  const kicked = await step('B is kicked and sees why', a, async () => {
    await kickOrBan(false)
    const err = await b.page.waitForSelector('.join-error', { timeout: 15000 }).then((e) => e.innerText()).catch(() => '')
    return { ok: /kick/i.test(err), detail: JSON.stringify(err) }
  })

  // 6.
  console.log('\n  A bans B')
  if (kicked) {
    await b.page.click('button[type=submit]')
    await b.page.waitForSelector('.workspace', { timeout: args.timeout })
  }
  const banned = await step('B is banned and sees why', a, async () => {
    await kickOrBan(true)
    const err = await b.page.waitForSelector('.join-error', { timeout: 15000 }).then((e) => e.innerText()).catch(() => '')
    return { ok: /ban/i.test(err), detail: JSON.stringify(err) }
  })
  if (banned) {
    await step('a banned rejoin is refused', a, async () => {
      await b.page.click('button[type=submit]')
      await sleep(1500)
      const err = await b.page.waitForSelector('.join-error', { timeout: 15000 }).then((e) => e.innerText()).catch(() => '')
      const inside = await b.page.locator('.workspace').count()
      return { ok: /ban/i.test(err) && inside === 0, detail: JSON.stringify(err) }
    })
  }

  // 7.
  console.log('\n  A lifts the ban')
  if (banned) {
    await step('A removes the ban in the ban list and saves', a, async () => {
      await openMenu(a, channelRow(a, 0))
      await menuItem(a, 'Ban list').click()
      const d = dialog(a)
      const remove = d.locator('button[aria-label^="Remove ban"]').first()
      await remove.waitFor({ timeout: 10000 })
      await remove.click()
      await d.locator('button', { hasText: /^Save$/ }).click()
      await d.waitFor({ state: 'detached', timeout: 10000 })
      return true
    })
    await step('B can join again', a, async () => {
      await b.page.click('button[type=submit]')
      const ok = await b.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => true).catch(() => false)
      return { ok }
    })
  } else {
    h.expectFail('A removes the ban in the ban list and saves', false, 'skipped: the ban step did not pass')
  }

  const errs = h.pageErrors(/WebTransport|connection|closed|kick|ban|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('the bootstrap admin can create, restrict, kick, ban and unban.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
