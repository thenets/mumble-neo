/**
 * Chat picture transfers and the microphone bar against a real server.
 *
 *   - pictures: alice pastes a 3000 × 2000 photo of noise (a PNG of tens of
 *     MB) with the server's limit lowered to 1 MB; the dialog fits it, the
 *     upload goes over the real blob stream in pieces (the progress item's
 *     bar is seen between 0 and 100), and bob receives the same bytes
 *     (under the limit and 4096 px). Then the same over the WebSocket relay
 *     (?transport=relay), whose streams are flow controlled.
 *   - the microphone: carol's browser refuses the microphone (no permission,
 *     no fake prompt): the bar says the browser has not granted microphone
 *     access, carol still hears alice (listen only), then the permission is
 *     granted and the bar goes by itself (navigator.permissions change) and
 *     carol's microphone opens.
 *
 * Usage:
 *   E2E_TARGET=transfers-e2e.mjs E2E_SERVER_ARGS='-max-attachment-bytes 1048576' integration/run.sh
 *   make e2e-transfers
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

/** Paste a w×h noise PNG into the composer; send it with a caption once fitted. Records the progress values seen. */
async function sendPicture(peer, caption, w, h) {
  const page = peer.page
  await page.evaluate(
    async ([w, h]) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      const img = g.createImageData(w, h)
      let x = 99
      for (let i = 0; i < img.data.length; i += 4) {
        x = (Math.imul(x, 1103515245) + 12345) >>> 0
        img.data[i] = x >>> 24
        img.data[i + 1] = (x >>> 16) & 255
        img.data[i + 2] = (x >>> 8) & 255
        img.data[i + 3] = 255
      }
      g.putImageData(img, 0, 0)
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
      const dt = new DataTransfer()
      dt.items.add(new File([blob], 'noise.png', { type: 'image/png' }))
      // Every progress value the sending item shows, until it goes.
      window.__seen = []
      new MutationObserver(() => {
        const v = document.querySelector('[data-transfer=send] [role=progressbar]')?.getAttribute('aria-valuenow')
        if (v != null && window.__seen.at(-1) !== Number(v)) window.__seen.push(Number(v))
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-valuenow'] })
      const el = document.querySelector('.composer-input')
      el.focus()
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    },
    [w, h],
  )
  const dialog = page.locator('[role=dialog].attach-dialog')
  await dialog.waitFor({ timeout: 10000 })
  await page.waitForFunction(() => document.querySelector('.attach-dialog [data-attach-state]') && !document.querySelector('.attach-dialog [data-attach-state=preparing]'), null, { timeout: 60000 })
  const out = await dialog.locator('[data-attach-out]').textContent().catch(() => '')
  await dialog.locator('input.dlg-input').fill(caption)
  await dialog.getByRole('button', { name: 'Send' }).click()
  await dialog.waitFor({ state: 'detached', timeout: 10000 })
  return out
}

/** The picture under `caption` in peer's log, once loaded: its size, its caption (name · bytes) and its pixels' digest (null on timeout). */
async function received(peer, caption, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const r = await peer.page.evaluate(async (m) => {
      const body = [...document.querySelectorAll('.conv-msg__body')].find((el) => el.textContent.includes(m))
      const img = body?.querySelector('.conv-msg__attachments img')
      if (!img || !img.complete || !img.naturalWidth) return null
      // The page's CSP keeps fetch() off blob: URLs: compare the decoded pixels instead.
      const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight)
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0)
      const px = g.getImageData(0, 0, c.width, c.height).data
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', px))
      const caption = body.querySelector('.conv-photo__caption')?.textContent ?? ''
      return { w: img.naturalWidth, h: img.naturalHeight, caption, sha: Array.from(d.slice(0, 8), (x) => x.toString(16).padStart(2, '0')).join('') }
    }, caption)
    if (r) return r
    await sleep(250)
  }
  return null
}

/**
 * Open the picture under `caption` in peer's photo viewer and watch every
 * frame: it must appear centred, at its size, with no slide or zoom running.
 */
async function opensCentred(peer, caption) {
  const page = peer.page
  await page.evaluate(() => {
    const seen = (window.__pv = [])
    let t0 = performance.now() + 5000
    const tick = () => {
      const img = document.querySelector('[data-pv-image]')
      const stage = document.querySelector('.pv-stage')
      if (img && stage && getComputedStyle(img).visibility !== 'hidden') {
        if (!seen.length) t0 = performance.now()
        const a = img.getBoundingClientRect()
        const s = stage.getBoundingClientRect()
        seen.push({ dx: Math.round(a.left + a.width / 2 - s.left - s.width / 2), dy: Math.round(a.top + a.height / 2 - s.top - s.height / 2), moving: img.getAnimations().length })
      }
      if (performance.now() - t0 < 600) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const body = page.locator('.conv-msg__body', { hasText: caption })
  await body.locator('.conv-msg__attachments img').click()
  await page.waitForFunction(() => window.__pv.length > 0, null, { timeout: 10000 }).catch(() => {})
  await sleep(800)
  const seen = await page.evaluate(() => window.__pv)
  await page.keyboard.press('Escape')
  const off = seen.filter((f) => Math.abs(f.dx) > 1 || Math.abs(f.dy) > 1 || f.moving)
  return { ok: seen.length > 0 && off.length === 0, detail: `${seen.length} frames, ${off.length} off-centre or moving, first ${JSON.stringify(off[0] ?? null)}` }
}

/**
 * The viewer's zoom on a real server's picture: at actual size, three quick
 * mouse wheel notches around a point off centre zoom ×1.2 each, at once,
 * with the picture point under the pointer still on every frame, no CSS
 * transition and nothing moving once the wheel stops (the fake engine's
 * instant pictures could hide a placement that waits on the load).
 */
async function zoomsCalmly(peer, caption) {
  const page = peer.page
  const body = page.locator('.conv-msg__body', { hasText: caption })
  await body.locator('.conv-msg__attachments img').click()
  await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0, null, { timeout: 10000 })
  const stage = page.locator('.pv-stage')
  const sb = await stage.boundingBox()
  await stage.focus()
  await page.keyboard.press('0')
  await stage.dblclick({ position: { x: sb.width / 2, y: sb.height / 2 } })
  await sleep(300)
  const at = { x: sb.x + sb.width / 2 + 150, y: sb.y + sb.height / 2 + 80 }
  await page.mouse.move(at.x, at.y)
  await page.evaluate(() => {
    const frames = (window.__pvz = [])
    window.__pvzOn = true
    const tick = () => {
      const img = document.querySelector('[data-pv-image]')
      if (!img || !window.__pvzOn) return
      const r = img.getBoundingClientRect()
      frames.push({ t: performance.now(), x: r.x, y: r.y, w: r.width, h: r.height, anim: img.getAnimations().length })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await sleep(50)
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -100)
    await sleep(40)
  }
  await sleep(500)
  const frames = await page.evaluate(() => {
    window.__pvzOn = false
    return window.__pvz
  })
  await page.keyboard.press('Escape')
  const [f0, last] = [frames[0], frames.at(-1)]
  const u = { x: (at.x - f0.x) / f0.w, y: (at.y - f0.y) / f0.h }
  const drift = Math.max(...frames.map((f) => Math.hypot(f.x + u.x * f.w - at.x, f.y + u.y * f.h - at.y)))
  const animated = frames.filter((f) => f.anim).length
  const moving = frames.filter((f) => f.t > last.t - 300 && (Math.abs(f.x - last.x) > 0.5 || Math.abs(f.w - last.w) > 0.5)).length
  const ratio = last.w / f0.w
  const ok = ratio > 1.6 && ratio < 1.85 && drift <= 2 && animated === 0 && moving === 0
  return { ok, detail: `×${ratio.toFixed(3)} over ${frames.length} frames, drift ${drift.toFixed(2)}px, ${animated} animated, ${moving} moving after` }
}

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`transfers against ${h.url}`)

  const a = await h.join({ name: `alice${RUN}`, voice: 'alice' })
  const b = await h.join({ name: `bob${RUN}`, voice: 'bob' })
  await Promise.all([h.connected(a), h.connected(b)])
  // The server runs with -max-attachment-bytes 1048576 (make e2e-transfers); the client reads it from ServerConfig.
  const limit = 1 << 20

  for (const via of ['quic', 'relay']) {
    let sender = a
    let receiver = b
    if (via === 'relay') {
      sender = await h.join({ name: `dave${RUN}`, query: '?transport=relay' })
      await h.connected(sender)
      await sleep(1500)
      const st = await sender.stats().catch(() => null)
      h.check('relay: dave rides the WebSocket relay', st?.transport === 'relay', JSON.stringify(st?.transport))
    }
    const caption = `photo ${via} ${RUN}`
    const out = await sendPicture(sender, caption, 3000, 2000)
    h.check(`${via}: the dialog fits the photo and shows the final size`, /JPEG|WebP/.test(out), out)
    const mine = await received(sender, caption, args.timeout)
    const theirs = await received(receiver, caption, args.timeout)
    const seen = await sender.page.evaluate(() => window.__seen)
    // QUIC on a LAN takes a 1 MB stream in one or two ticks; the relay's flow control shows the steps.
    if (via === 'relay') h.check(`${via}: the sending item showed progress between 0 and 100`, seen.some((v) => v > 0 && v < 100) && seen.at(-1) === 100, JSON.stringify(seen.slice(0, 12)))
    else h.check(`${via}: the sending item went from 0 to 100`, seen[0] === 0 && seen.at(-1) === 100, JSON.stringify(seen.slice(0, 12)))
    h.check(`${via}: ${receiver.name} receives the picture`, !!theirs, JSON.stringify(theirs))
    h.check(`${via}: …the same picture the sender sent`, theirs && mine && theirs.sha === mine.sha, `${mine?.sha} / ${theirs?.sha}`)
    const kb = Number(/· ([\d.]+) KB$/.exec(theirs?.caption ?? '')?.[1] ?? NaN)
    h.check(`${via}: …under the limit and the side`, theirs && kb * 1024 <= limit && Math.max(theirs.w, theirs.h) <= 4096, JSON.stringify(theirs))
    const shown = await opensCentred(receiver, caption)
    h.check(`${via}: the photo viewer shows it centred from the first frame, without sliding in`, shown.ok, shown.detail)
    const zoom = await zoomsCalmly(receiver, caption)
    h.check(`${via}: three wheel notches zoom ×1.2 each around the pointer, at once, without sliding`, zoom.ok, zoom.detail)
  }

  // The microphone refused by the browser: carol (Chromium's prompt answers no).
  const c = await h.join({ name: `carol${RUN}`, micDenied: true })
  await h.connected(c)
  const bar = c.page.locator('.mic-bar')
  const shown = await bar.waitFor({ timeout: 15000 }).then(() => true, () => false)
  const text = shown ? await bar.textContent() : ''
  h.check('carol: the browser refused the microphone and the bar says so', /The browser has not granted microphone access\./.test(text), text)
  const heard = await h.hearPeer(c, a, Math.max(args.settle, 15000))
  h.check('carol: listen only still works (hears alice)', heard.heard, JSON.stringify(heard))
  await bar.getByRole('button', { name: 'Try again' }).click()
  await sleep(1500)
  h.check('carol: Try again, still refused, keeps the bar', (await bar.count()) === 1 && (await bar.getByRole('button', { name: 'Try again' }).isEnabled()))

  // The permission changes to allowed: erin. Headless Chromium cannot change
  // a refusal live, so getUserMedia refuses and navigator.permissions says
  // denied until the test allows both, and fires the change.
  const e = await h.join({
    name: `erin${RUN}`,
    beforeGoto: (page) =>
      page.addInitScript(() => {
        const status = new EventTarget()
        let state = 'denied'
        Object.defineProperty(status, 'state', { get: () => state })
        Object.defineProperty(status, 'name', { value: 'microphone' })
        const query = navigator.permissions.query.bind(navigator.permissions)
        navigator.permissions.query = (d) => (d?.name === 'microphone' ? Promise.resolve(status) : query(d))
        const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = (c) => (state === 'granted' ? gum(c) : Promise.reject(new DOMException('Permission denied', 'NotAllowedError')))
        window.__allowMic = () => {
          state = 'granted'
          status.dispatchEvent(new Event('change'))
        }
      }),
  })
  await h.connected(e)
  const ebar = e.page.locator('.mic-bar')
  const eShown = await ebar.waitFor({ timeout: 15000 }).then(() => true, () => false)
  const eText = eShown ? await ebar.textContent() : ''
  h.check('erin: refused for good, the bar points at the address bar', /address bar/.test(eText), eText)
  await e.page.evaluate(() => window.__allowMic())
  const gone = await ebar.waitFor({ state: 'detached', timeout: 15000 }).then(() => true, () => false)
  h.check('erin: the permission changing to allowed hides the bar by itself', gone)
  const sending = await e.page
    .waitForFunction(() => (window.__mumbleNeo?.stats?.framesEncoded ?? 0) > 0, null, { timeout: 15000 })
    .then(() => true, () => false)
  h.check('erin: …and her microphone opens (frames encoded)', sending)

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no browser logged an error', errs.length === 0, `${errs.length} errors`)
  await h.finish('Pictures crossed over QUIC and the relay with real progress; a refused microphone shows the bar and comes back.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
