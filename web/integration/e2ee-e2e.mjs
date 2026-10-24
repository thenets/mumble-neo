/**
 * Real-browser end-to-end encryption test: the audience of a speaker's key
 * follows who may hear her (docs/e2ee.md sections 4 and 5).
 *
 * Three browsers, then a fourth: alice talks (alice fixture), bob talks (bob
 * fixture), carol and dave only listen. carol is the admin (bootstrap token)
 * so she can make a second channel. alice's settings carry a voice target
 * bound to J that whispers to carol (by fingerprint, as the editor stores
 * it). The tap (tap.mjs) measures who hears whom by session and frequency;
 * alice's debug hook says how many sessions hold her current key for each
 * stream and which key that is.
 *
 *   1. everyone in one channel hears alice; her channel key is held by 2;
 *   2. a leaver: carol moves away, stops hearing alice, and alice's next key
 *      is made without her;
 *   3. a listener: carol listens to alice's channel and hears her (key for 2
 *      again); stops listening and is a leaver again;
 *   4. a whisper: alice holds J, carol (elsewhere) hears her, bob does not,
 *      and alice's whisper key is held by carol alone;
 *   5. a joiner: dave joins late and hears alice under a new key;
 *   6. what the server relayed is ciphertext (e2ee-checks.mjs).
 *
 * Usage: E2E_TARGET=e2ee-e2e.mjs web/integration/run.sh, or
 *   node integration/e2ee-e2e.mjs --url https://host:port/ (with E2E_ADMIN_TOKEN)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'
import { checkHookHasNoKeys, checkServerSawCiphertext, e2eeStats, sessionOf } from './e2ee-checks.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''

async function until(f, within, every = 250) {
  const deadline = Date.now() + within
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() > deadline) return null
    await sleep(every)
  }
}

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`real-browser end-to-end encryption test against ${h.url}`)
  if (!TOKEN) {
    console.log('SKIP: no E2E_ADMIN_TOKEN (run through run.sh)')
    process.exit(2)
  }

  const users = (p) => p.page.evaluate(() => (window.mumbleNeo?.getUsers() ?? []).map((u) => ({ ...u })))
  const channelRow = (p, id) => p.page.locator(`[data-channel-id="${id}"] > .channel-row`).first()
  const menuItem = (p, text) => p.page.locator('[data-context-menu] [role=menuitem]', { hasText: text }).first()
  const enter = async (p, id) => {
    await p.page.locator(`[data-channel-id="${id}"] > .channel-row button.channel`).click()
    return until(async () => (await users(p)).find((u) => u.name === p.name)?.channel === id, 8000)
  }
  /** alice's key for a stream as her hook reports it: { keyId, audience }. */
  const aliceKey = async (stream) => (await e2eeStats(alice))?.streams?.[stream] ?? null
  /** Wait until alice's key for stream is held by n sessions; returns it. */
  const keyHeldBy = (stream, n, within = 10000) => until(async () => {
    const k = await aliceKey(stream)
    return k && k.audience === n ? k : null
  }, within)

  // ─── setup ────────────────────────────────────────────────────────────────
  const carol = await h.join({ name: `carol${RUN}`, adminToken: TOKEN })
  const bob = await h.join({ name: `bob${RUN}`, voice: 'bob' })
  await h.connected(carol)
  const carolFp = (await carol.hook())?.identity?.fingerprint ?? ''
  h.check('carol has a fingerprint to whisper to', /^[0-9a-f]{64}$/.test(carolFp))
  const alice = await h.join({
    name: `alice${RUN}`,
    voice: 'alice',
    beforeGoto: (page) =>
      page.addInitScript((fp) => {
        // A voice target as the editor stores it: whisper to carol, held on J.
        if (localStorage.getItem('mumble-neo:settings:v1')) return
        localStorage.setItem(
          'mumble-neo:settings:v1',
          JSON.stringify({ version: 8, settings: { voiceTargets: [{ id: 1, label: 'carol', key: 'KeyJ', targets: [{ fingerprints: [fp] }] }] } }),
        )
      }, carolFp),
  })
  for (const p of [alice, bob, carol]) h.check(`${p.name} is connected`, await h.connected(p))
  await h.seesAll(alice, [bob.name, carol.name])

  // ─── 1. one channel ───────────────────────────────────────────────────────
  console.log('\n  1. one channel: everyone hears alice, two sessions hold her key')
  for (const p of [bob, carol]) {
    const r = await h.hearPeer(p, alice, args.settle)
    h.check(`${p.name} hears alice`, r.heard, `${r.peakHz} Hz, ${r.ratio.toFixed(1)}x`)
  }
  const k1 = await keyHeldBy(0, 2)
  h.check("alice's channel key is held by bob and carol", Boolean(k1), JSON.stringify(await aliceKey(0)))

  // ─── 2. a leaver ──────────────────────────────────────────────────────────
  console.log('\n  2. a leaver: carol moves to another channel')
  await channelRow(carol, 0).click({ button: 'right' })
  await menuItem(carol, 'Create subchannel').click()
  const dlg = carol.page.locator('[role=dialog]').last()
  await dlg.locator('input.dlg-input').first().fill(`Away ${RUN}`)
  await dlg.locator('button', { hasText: /^Create$/ }).click()
  const row = carol.page.locator('[data-channel-id]', { has: carol.page.locator('.channel-name', { hasText: `Away ${RUN}` }) }).last()
  await row.waitFor({ timeout: 10000 }).catch(() => undefined)
  const away = Number(await row.getAttribute('data-channel-id').catch(() => NaN))
  h.check('carol made a second channel', Number.isFinite(away) && away > 0, `channel ${away}`)
  if (away > 0) h.check('carol moves there', Boolean(await enter(carol, away)))
  const k2 = await keyHeldBy(0, 1)
  h.check("alice's next channel key leaves carol out", Boolean(k2) && k2.keyId > (k1?.keyId ?? 0), `${JSON.stringify(k1)} -> ${JSON.stringify(k2)}`)
  const gone = await h.waitForSilence(carol, alice, 5000)
  h.check('carol no longer hears alice', gone.silent, `peak rms ${gone.peakRms.toFixed(4)}`)
  const still = await h.hearPeer(bob, alice, args.settle)
  h.check('bob still hears alice under the new key', still.heard, `${still.ratio.toFixed(1)}x`)

  // ─── 3. a listener ────────────────────────────────────────────────────────
  console.log("\n  3. a listener: carol listens to alice's channel, then stops")
  await channelRow(carol, 0).click({ button: 'right' })
  await menuItem(carol, 'Listen to channel').click()
  const k3 = await keyHeldBy(0, 2)
  h.check("alice's key reaches carol as a listener", Boolean(k3) && k3.keyId > (k2?.keyId ?? 0), JSON.stringify(k3))
  const listened = await h.hearPeer(carol, alice, args.settle)
  h.check('carol hears alice by listening', listened.heard, `${listened.peakHz} Hz, ${listened.ratio.toFixed(1)}x`)
  await channelRow(carol, 0).click({ button: 'right' })
  await menuItem(carol, 'Stop listening').click()
  const k4 = await keyHeldBy(0, 1)
  h.check('carol stopping listening is a leaver: a new key without her', Boolean(k4) && k4.keyId > (k3?.keyId ?? 0), JSON.stringify(k4))
  const quiet = await h.waitForSilence(carol, alice, 5000)
  h.check('carol no longer hears alice', quiet.silent, `peak rms ${quiet.peakRms.toFixed(4)}`)

  // ─── 4. a whisper ─────────────────────────────────────────────────────────
  console.log('\n  4. a whisper: alice holds J and whispers to carol')
  await alice.page.bringToFront()
  await alice.page.locator('.workspace').click({ position: { x: 5, y: 5 } }).catch(() => undefined)
  await alice.page.keyboard.down('KeyJ')
  try {
    const whisper = await h.hearPeer(carol, alice, args.settle)
    h.check('carol, in another channel, hears alice whisper', whisper.heard, `${whisper.peakHz} Hz, ${whisper.ratio.toFixed(1)}x`)
    const wk = await keyHeldBy(1, 1)
    h.check("alice's whisper key is held by carol alone", Boolean(wk), JSON.stringify(await aliceKey(1)))
    const bobQuiet = await h.waitForSilence(bob, alice, 4000)
    h.check('bob does not hear the whisper', bobQuiet.silent, `peak rms ${bobQuiet.peakRms.toFixed(4)}`)
  } finally {
    await alice.page.keyboard.up('KeyJ')
  }

  // ─── 5. a joiner ──────────────────────────────────────────────────────────
  console.log('\n  5. a joiner: dave joins late')
  const before = await aliceKey(0)
  const dave = await h.join({ name: `dave${RUN}` })
  h.check('dave is connected', await h.connected(dave))
  const joined = await h.hearPeer(dave, alice, args.settle)
  h.check('dave hears alice', joined.heard, `${joined.peakHz} Hz, ${joined.ratio.toFixed(1)}x`)
  const k5 = await keyHeldBy(0, 2)
  h.check("dave got a key made after he joined (alice's channel key is new, held by bob and dave)", Boolean(k5) && k5.keyId > (before?.keyId ?? 0), `${JSON.stringify(before)} -> ${JSON.stringify(k5)}`)

  // ─── 6. what the server saw ───────────────────────────────────────────────
  console.log('\n  6. the server relayed ciphertext only')
  for (const p of [alice, bob, carol, dave]) {
    const e = await e2eeStats(p)
    h.check(`${p.name}: no frame failed authentication`, e && e.authFailed === 0 && e.replayed === 0, e ? `opened ${e.framesOpened}, keys in ${e.keysReceived}, no key ${e.noKey}` : 'no stats')
    await checkHookHasNoKeys(h, p)
  }
  await checkServerSawCiphertext(h, dave, alice, await sessionOf(dave, alice.name))

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no browser logged an error', errs.length === 0, `${errs.length} errors`)
  await h.finish("alice's key followed her audience: leavers lost it, listeners, whispers and joiners got new ones.")
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
