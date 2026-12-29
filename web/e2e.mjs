/**
 * The quick end-to-end check: two real browsers join a mumble-neo server and
 * voice crosses between them.
 *
 * Proves the whole chain at the counter level: WebCodecs Opus in the engine
 * worker, WebTransport datagrams, the server's router, and the other browser's
 * decoder. integration/voice-e2e.mjs goes further and identifies *whose* voice
 * came out, by frequency; this one is the fast smoke test.
 *
 * Asserts, for both browsers: the debug hook says connected over QUIC,
 * datagramsRecv > 0 with a speaker decoding, both names are in .members,
 * the rail shows the server's name (.rail-title), and an image pasted into one
 * composer (through the confirmation dialog) shows in the other's chat.
 *
 * Usage:
 *   node e2e.mjs [--url https://host:port/] [--timeout 30000]
 *   E2E_TARGET=../e2e.mjs integration/run.sh       (make e2e: owns the server)
 * Exits 2 when nothing answers, so CI can treat that as a skip.
 */
import { Harness, parseArgs, RUN, sleep } from './integration/harness.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`E2E against ${h.url}`)

  const a = await h.join({ name: `alice${RUN}`, voice: 'alice' })
  const b = await h.join({ name: `bob${RUN}`, voice: 'bob' })

  const waitForVoice = async (peer) => {
    const deadline = Date.now() + args.timeout
    let hook = null
    while (Date.now() < deadline) {
      hook = await peer.hook()
      const decoding = Object.values(hook?.speakers ?? {}).some((s) => s.framesDecoded > 0)
      if (hook?.stats?.connected && hook.stats.datagramsRecv > 0 && decoding) break
      await sleep(500)
    }
    return hook
  }
  const [ha, hb] = await Promise.all([waitForVoice(a), waitForVoice(b)])

  for (const [peer, hook, other] of [[a, ha, b], [b, hb, a]]) {
    const s = hook?.stats
    h.check(`${peer.name} is connected over QUIC`, hook?.phase === 'connected' && s?.connected && s.transport === 'quic', `phase=${hook?.phase}`)
    const decoded = Object.values(hook?.speakers ?? {}).reduce((n, x) => n + x.framesDecoded, 0)
    h.check(`${peer.name} received voice from ${other.name}`, (s?.datagramsRecv ?? 0) > 0 && decoded > 0, `datagramsRecv=${s?.datagramsRecv} framesDecoded=${decoded}`)
    const r = await h.seesAll(peer, [peer.name, other.name], 10000)
    h.check(`${peer.name}'s member list shows both names`, r.ok)
  }

  const rail = (await a.page.innerText('.rail-title').catch(() => '')).trim()
  h.check('the rail shows the server name', rail.length > 0, rail || '(none)')

  // An image pasted into alice's composer waits in the confirmation dialog,
  // goes up as an attachment blob and shows in bob's chat.
  const caption = `pasted ${RUN}`
  const took = await a.page.evaluate(async () => {
    const cv = document.createElement('canvas')
    cv.width = 120
    cv.height = 80
    const g = cv.getContext('2d')
    g.fillStyle = '#3a7bd5'
    g.fillRect(0, 0, 120, 80)
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png'))
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'image.png', { type: 'image/png' }))
    const el = document.querySelector('.composer-input')
    el.focus()
    return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  const dialog = a.page.locator('[role=dialog].attach-dialog')
  const opened = await dialog.waitFor({ timeout: 5000 }).then(() => true, () => false)
  h.check(`pasting an image into ${a.name}'s composer opens the confirmation dialog`, took && opened)
  if (opened) {
    await dialog.locator('input.dlg-input').fill(caption)
    await dialog.getByRole('button', { name: 'Send' }).click()
    await dialog.waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined)
    const shown = await b.page
      .waitForFunction(
        (m) =>
          [...document.querySelectorAll('.conv-msg__body')].some(
            (el) => el.textContent.includes(m) && [...el.querySelectorAll('.conv-msg__attachments img')].some((img) => img.naturalWidth === 120),
          ),
        caption,
        { timeout: args.timeout },
      )
      .then(() => true, () => false)
    // On a failure, what each side shows: the messages and their pictures.
    const seen = (p) =>
      p.page
        .evaluate(() =>
          [...document.querySelectorAll('.conv-msg__body')].slice(-3).map((el) => ({
            text: el.textContent.slice(0, 80),
            imgs: [...el.querySelectorAll('.conv-msg__attachments img')].map((img) => `${img.naturalWidth}x${img.naturalHeight} complete=${img.complete} ${img.src.slice(0, 40)}`),
          })),
        )
        .catch((err) => String(err))
    h.check(`the image and its caption reach ${b.name}`, shown, shown ? '' : JSON.stringify({ [b.name]: await seen(b), [a.name]: await seen(a) }))
  }

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('neither browser logged an error', errs.length === 0, `${errs.length} errors`)

  await h.finish('Opus crossed browser -> WebTransport -> mumble-neo -> browser, both ways.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
