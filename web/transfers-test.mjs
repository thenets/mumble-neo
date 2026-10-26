/**
 * Chat picture transfers and the microphone information bar, against the
 * fake engine (no server). The fake keeps what you upload
 * (window.__mumbleNeoFake.attachmentUploads()), refuses an attachment the
 * way the server does (its types, its live max_attachment_bytes, bytes that
 * are not what they claim), and moves attachments at a set rate
 * (setBlobRate) so the progress can be watched:
 *
 *   - any picture the browser decodes is offered and fitted: PNG, JPEG,
 *     WebP and GIF that fit go as they are (an animated GIF keeps its
 *     frames); BMP, AVIF (with transparency), ICO and SVG are converted; a
 *     HEIC file (Chromium cannot decode it), a PDF and a damaged PNG are
 *     refused with a sentence; the dialog shows what will really go
 *   - an oversize photo (5000 × 3500 of noise) ends under the live byte
 *     limit and CHAT_MAX_SIDE with its aspect; a small-bytes picture wider
 *     than the side is scaled down; a transparent one keeps transparency; an
 *     admin lowering the limit while the dialog is open re-fits it; one that
 *     cannot fit even small says so and cannot be sent
 *   - sending: the dialog closes and an inline item ("Sending x (1.2 MB)",
 *     time left, the green bar moving, Cancel) sits in the log until the
 *     message replaces it; Cancel stops it and sends nothing; a refused
 *     upload turns red, says why and Try again sends it
 *   - receiving: "Receiving image-….jpg from Alice" with the two monitors and
 *     a moving bar, replaced by the picture; Cancel leaves "You cancelled…",
 *     and Download fetches it
 *   - the microphone bar: refused (the design's sentence, Try again, which
 *     opens the mic once it works), refused for good (address bar / site
 *     settings), the permission turning to allowed hides it by itself, no
 *     device and in use; chat keeps working while it shows
 *   - desktop and phone, light and dark; screenshots into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5335/ SHOTS=/some/dir node transfers-test.mjs
 *   make transfers-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5335/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './transfers-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MAX_SIDE = 4096
const SENDABLE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

// Pictures canvas cannot make, made with ImageMagick once and kept here.
const AVIF_ALPHA =
  'AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAAXBtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAADRpbG9jAAAAAERAAAIAAQAAAAABlAABAAAAAAAAAGwAAgAAAAACAAABAAAAAAAAACgAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABhdjAxAAAAABVpbmZlAgAAAAACAABhdjAxAAAAAA5waXRtAAAAAAABAAAAr2lwcnAAAACKaXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAUAAAADIAAAAEHBpeGkAAAAAAwwMDAAAAAxhdjFDgUB8AAAAAA5waXhpAAAAAAEMAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAdaXBtYQAAAAAAAAACAAEDgQIDAAIEhAIFhgAAABppcmVmAAAAAAAAAA5hdXhsAAIAAQABAAAAnG1kYXQSAAoKWCHn+OxoCGg3CDJcRIAA4444QLUrLRB4swaEIqprEFNNXXv8xytkW0GdrbVnkbwm4vLENMsyoJ0Pd38OiGkRT/0pnLpqIoaQ6XnkZB4XAEVncVv13PqUcJlHnCNxDWefnxJ47NObYCASAAoGWCHn+Ox1MhwSAA44QLYY02Py+jJAJ5uXGrjHG4uRqi0IXjlA'
const GIF_ANIMATED =
  'R0lGODlhQAAwAPUAAP8AAPoABfQAC+8AEOkAFuQAG94AIdkAJtQAK84AMckANsMAPL4AQbgAR7MATK4AUagAV6MAXJ0AYpgAZ5IAbY0AcogAd4IAfX0AgncAiHIAjW0AkmcAmGIAnVwAo1cAqFEArkwAs0cAuEEAvjwAwzYAyTEAzisA1CYA2SEA3hsA5BYA6RAA7wsA9AUA+gAA/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAAAAAACwAAAAAQAAwAAAG/0CAcEgsGo/IpDIZaDqf0Kh0Sq1SBdisdsvter/g72BMLpvP6LR6rSa43/C4fE6v2+uFvH7P7/v/gIGABoSFhoeIiYqLjIsHj5CRkpOUlZaXlgiam5ydnp+goaKhCaWmp6ipqqusrawKsLGys7S1tre4twu7vL2+v8DBwsPCDMbHyMnKy8zNzs0N0dLT1NXW19jZ2A7c3d7f4OHi4+TjD+fo6err7O3u7+4Q8vP09fb3+Pn6+RH9/v8AAwocSLAgQQkIEypcyLChw4cQH06YSLGixYsYM2rcqJGCx48gQ4ocSbKkyZIVUqpcybKly5cwY8K0QLOmzZs4c+rcyXPnhf+fQIMKHUq0qNGjRjEoXcq0qdOnUKNKjZqhqtWrWLNq3cq1K1cNYMOKHUu2rNmzaM9uWMu2rdu3cOPKnSuXg927ePPq3cu3r9++HQILHky4sOHDiBMj9sC4sePHkCNLnkx58ofLmDNr3sy5s+fPnkGIHk26tOnTqFOrTh2itevXsGPLnk27Nm0RuHPr3s27t+/fwH+PGE68uPHjyJMrX66chPPn0KNLn069uvXqJbJr3869u/fv4MODN0G+vPnz6NOrX89+/Yn38OPLn0+/vv379lHo38+/v///AAYoYIApFGjggQgmqOCCDDbIoAoQRijhhBRWaOGFGF64woYcduhB4YcghijiiCKyYOKJKKao4oostuhiiy3EKOOMNNZo44045oijCzz26OOPQAYp5JBEDvnCkUgmqeSSTDbp5JNOBgEAIfkEABQAAAAsAAAAAEAAMAAABv/Al3BILBqPyKQy6Wo6n9CodEqtUlvYrHbL7Xq/4C9rTC6bz+i0eq1eud/wuHxOr9vrqrx+z+/7/4CBgCmEhYaHiImKi4yLKI+QkZKTlJWWl5YnmpucnZ6foKGioSalpqeoqaqrrK2sJbCxsrO0tba3uLcku7y9vr/AwcLDwiPGx8jJysvMzc7NItHS09TV1tfY2dgh3N3e3+Dh4uPk4yDn6Onq6+zt7u/uH/Lz9PX29/j5+vke/f7/AAMKHEiwIMEOCBMqXMiwocOHEB9ymEixosWLGDNq3Khxg8ePIEOKHEmypMmSGlKqXMmypcuXMGPCzECzps2bOHPq3MlzJ4b/n0CDCh1KtKjRo0YvKF3KtKnTp1CjSo1qoarVq1izat3KtSvXCmDDih1LtqzZs2jPUljLtq3bt3Djyp0rd4Ldu3jz6t3Lt6/fvhICCx5MuLDhw4gTI47AuLHjx5AjS55MeTKEy5gza97MubPnz54fiB5NurTp06hTq07toLXr17Bjy55NuzbtBrhz697Nu7fv38B/MxhOvLjx48iTK1+ufIHz59CjS59Ovbr16gqya9/Ovbv37+DDg09Avrz58+jTq1/Pfj2C9/Djy59Pv779+/YP6N/Pv7///wAGKGCABhRo4IEIJqjgggw2yGABEEYo4YQUVmjhhRheSMCGHHboQeGHIIYo4ogiDmDiiSimqOKKLLboYosCxCjjjDTWaOONOOaIYwA89ujjj0AGKeSQRA4JwJFIJqnkkkw26eSTTgYBADs='
const HEIC =
  'AAAAGGZ0eXBoZWl4AAAAAG1pZjFoZWl4AAABaG1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAImlsb2MAAAAAREAAAQABAAAAAAGIAAEAAAAAAAAASwAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAADnBpdG0AAAAAAAEAAADoaXBycAAAAMlpcGNvAAAAdWh2Y0MBBAgAAACZuAAAAAAe8AD8/fz8AAAPA2AAAQAXQAEMAf//BAgAAAMAmbgAAAMAAB66AkBhAAEAKkIBAQQIAAADAJm4AAADAAAeoCCBBFKW6uSmubgIaDAgAAADAyAAAAMAIWIAAQAGRAHBc8CJAAAAFGlzcGUAAAAAAAAAQAAAAEAAAAAoY2xhcAAAAEAAAAABAAAAMAAAAAEAAAAAAAAAAv////AAAAACAAAAEHBpeGkAAAAAAwwMDAAAABdpcG1hAAAAAAAAAAEAAQSBAgSDAAAAU21kYXQAAABHKAGvE4D1ZyJht3T8vAQj/xviND5bnErLMkBRQrPbSsm7R7v4nZQ9gHlsOTN+bInNPewPhIfVVanhZLzB6o9RHKecYdIxPIA='

/** A 24-bit BMP, w×h, a gradient. */
function bmp(w, h) {
  const row = Math.ceil((w * 3) / 4) * 4
  const b = Buffer.alloc(54 + row * h)
  b.write('BM', 0, 'latin1')
  b.writeUInt32LE(b.length, 2)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  b.writeInt32LE(w, 18)
  b.writeInt32LE(h, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(24, 28)
  b.writeUInt32LE(row * h, 34)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = 54 + y * row + x * 3
      b[o] = 200
      b[o + 1] = Math.round((x / w) * 255)
      b[o + 2] = 40
    }
  return b
}

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

async function joined({ width = 1440, height = 900, colorScheme = 'light' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  await page.fill('#display-name', 'Zed')
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 20000 })
  await page.waitForFunction(() => window.__mumbleNeoFake?.status().phase === 'connected')
  await page.evaluate(() => {
    /** A File from a spec: { b64 } bytes, or a canvas drawing { w, h, type, noise, alpha, quality }. */
    window.__mk = async (s) => {
      if (s.b64) return new File([Uint8Array.from(atob(s.b64), (c) => c.charCodeAt(0))], s.name, { type: s.type ?? '' })
      if (s.text) return new File([s.text], s.name, { type: s.type ?? '' })
      const c = document.createElement('canvas')
      c.width = s.w
      c.height = s.h
      const g = c.getContext('2d')
      if (!s.alpha) {
        const grad = g.createLinearGradient(0, 0, s.w, s.h)
        grad.addColorStop(0, `hsl(${s.hue ?? 200} 70% 55%)`)
        grad.addColorStop(1, `hsl(${(s.hue ?? 200) + 60} 70% 35%)`)
        g.fillStyle = grad
        g.fillRect(0, 0, s.w, s.h)
      } else {
        // Transparent, with an opaque disc in the middle.
        g.fillStyle = '#2a7de1'
        g.beginPath()
        g.arc(s.w / 2, s.h / 2, Math.min(s.w, s.h) / 3, 0, Math.PI * 2)
        g.fill()
      }
      if (s.noise) {
        const img = g.getImageData(0, 0, s.w, s.h)
        const d = img.data
        let x = 7
        for (let i = 0; i < d.length; i += 4) {
          x = (x * 1103515245 + 12345) >>> 0
          d[i] = (d[i] + (x & 63)) & 255
          d[i + 1] = (d[i + 1] + ((x >> 8) & 63)) & 255
          d[i + 2] = (d[i + 2] + ((x >> 16) & 63)) & 255
        }
        g.putImageData(img, 0, 0)
      }
      const blob = await new Promise((r) => c.toBlob(r, s.type, s.quality ?? 0.92))
      c.width = c.height = 0
      return new File([blob], s.name, { type: s.type })
    }
    /** Paste files into the composer (desktop or phone). */
    window.__paste = async (specs) => {
      const dt = new DataTransfer()
      for (const s of specs) dt.items.add(await window.__mk(s))
      const el = document.querySelector('.composer-input')
      el.focus()
      return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }
    /** The last attachment you uploaded: its type, bytes, size in pixels, and the alpha at a corner. */
    window.__lastUpload = async () => {
      const b = window.__mumbleNeoFake.attachmentUploads().at(-1)
      if (!b) return null
      const bmp = await createImageBitmap(b)
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const g = c.getContext('2d')
      g.drawImage(bmp, 0, 0)
      const corner = g.getImageData(1, 1, 1, 1).data[3]
      return { type: b.type, size: b.size, w: bmp.width, h: bmp.height, corner }
    }
  })
  return { page, ctx, errors }
}

const fake = (page, f, arg) => page.evaluate(f, arg)
const setMax = (page, n) => fake(page, (n) => window.__mumbleNeoFake.send({ type: 'serverConfigSet', changes: { maxAttachmentBytes: n } }), n)
const dialog = (page) => page.locator('[role=dialog].attach-dialog')
const uploads = (page) => fake(page, () => window.__mumbleNeoFake.attachmentUploads().length)

/** Paste, wait until every item is fitted (or refused); the items' states and readouts. */
async function offer(page, specs) {
  await fake(page, (specs) => window.__paste(specs), specs)
  await dialog(page).waitFor({ timeout: 5000 })
  await page.waitForFunction(() => !document.querySelector('.attach-dialog [data-attach-state=preparing]'), null, { timeout: 60000 })
  return page.evaluate(() =>
    [...document.querySelectorAll('.attach-dialog .attach-item')].map((li) => ({
      state: li.dataset.attachState,
      out: li.querySelector('[data-attach-out]')?.textContent ?? '',
      text: li.textContent,
    })),
  )
}

/** Send the open dialog and wait for the message (the progress item gone, one more upload). */
async function sendAndWait(page) {
  const before = await uploads(page)
  await dialog(page).getByRole('button', { name: 'Send' }).click()
  await dialog(page).waitFor({ state: 'detached', timeout: 5000 })
  await page.waitForFunction((n) => window.__mumbleNeoFake.attachmentUploads().length > n && !document.querySelector('[data-transfer=send]'), before, { timeout: 30000 })
  return fake(page, () => window.__lastUpload())
}

// ── 1. Every format through the dialog ─────────────────────────────────────
{
  const { page, ctx, errors } = await joined()
  const formats = [
    { label: 'PNG', spec: { name: 'shot.png', type: 'image/png', w: 640, h: 400 }, asIs: 'image/png' },
    { label: 'JPEG', spec: { name: 'photo.jpg', type: 'image/jpeg', w: 800, h: 600 }, asIs: 'image/jpeg' },
    { label: 'WebP', spec: { name: 'pic.webp', type: 'image/webp', w: 500, h: 500 }, asIs: 'image/webp' },
    { label: 'animated GIF', spec: { name: 'anim.gif', type: 'image/gif', b64: GIF_ANIMATED }, asIs: 'image/gif' },
    { label: 'BMP', spec: { name: 'old.bmp', type: 'image/bmp', b64: bmp(320, 200).toString('base64') }, w: 320, h: 200 },
    { label: 'AVIF (transparent)', spec: { name: 'a.avif', type: 'image/avif', b64: AVIF_ALPHA }, w: 320, h: 200, alpha: true },
    { label: 'SVG', spec: { name: 'logo.svg', type: 'image/svg+xml', text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20" fill="#c33"/></svg>' } },
  ]
  for (const f of formats) {
    const [item] = await offer(page, [f.spec])
    check(`${f.label}: offered and fitted`, item?.state === 'ready', item?.text)
    if (f.asIs) check(`${f.label}: within the limits, sent as it is`, /Sent as it is/.test(item.text), item.text)
    else check(`${f.label}: converted, saying from what`, /Made to fit from/.test(item.text), item.text)
    if (f.label === 'PNG') await page.screenshot({ path: join(SHOTS, 'dialog-asis-light.png') })
    if (f.label === 'BMP') await page.screenshot({ path: join(SHOTS, 'dialog-converted-light.png') })
    const up = await sendAndWait(page)
    check(`${f.label}: what went up is a type the server takes`, up && SENDABLE.includes(up.type), JSON.stringify(up))
    if (f.asIs) check(`${f.label}: …the same type`, up.type === f.asIs, up.type)
    if (f.w) check(`${f.label}: …at its size`, up.w === f.w && up.h === f.h, `${up.w}×${up.h}`)
    if (f.alpha) check(`${f.label}: …transparency kept`, up.type !== 'image/jpeg' && up.corner < 255, JSON.stringify(up))
  }
  const gifSame = await page.evaluate(async (b64) => {
    const b = window.__mumbleNeoFake.attachmentUploads().find((x) => x.type === 'image/gif')
    const want = atob(b64)
    const got = new Uint8Array(await b.arrayBuffer())
    return got.length === want.length && got.every((x, i) => x === want.charCodeAt(i))
  }, GIF_ANIMATED)
  check('the animated GIF went up byte for byte (both frames kept)', gifSame)

  // Refused: HEIC (Chromium cannot decode it), a PDF, a damaged PNG.
  const refused = [
    { label: 'HEIC', spec: { name: 'IMG_0001.heic', type: 'image/heic', b64: HEIC }, re: /cannot open HEIC/ },
    { label: 'PDF', spec: { name: 'notes.pdf', type: 'application/pdf', text: '%PDF-1.7\n%…' }, re: /PDF, not an image/ },
    { label: 'damaged PNG', spec: { name: 'broken.png', type: 'image/png', b64: 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' }, re: /could not be read/ },
  ]
  for (const r of refused) {
    const [item] = await offer(page, [r.spec])
    check(`${r.label}: refused with a sentence`, item?.state === 'error' && r.re.test(item.text), item?.text)
    check(`${r.label}: …and Send is off`, await dialog(page).getByRole('button', { name: 'Send' }).isDisabled())
    if (r.label === 'HEIC') await page.screenshot({ path: join(SHOTS, 'dialog-refused-light.png') })
    await page.keyboard.press('Escape')
    await dialog(page).waitFor({ state: 'detached' })
  }
  check('formats: no page errors', errors.filter((e) => !/ERR_FILE_NOT_FOUND/.test(e)).length === 0, errors.slice(0, 3).join(' | '))
  await ctx.close()
}

// ── 2. Fitting to the live limits ──────────────────────────────────────────
{
  const { page, ctx, errors } = await joined({ colorScheme: 'dark' })
  await setMax(page, 1 << 20)
  await sleep(150)
  // An oversize photo: 5000 × 3500 of noise, tens of MB as PNG.
  const [big] = await offer(page, [{ name: 'huge.png', type: 'image/png', w: 5000, h: 3500, noise: true }])
  check('oversize PNG: fitted', big?.state === 'ready', big?.text)
  check('…the dialog shows the final size', /· \d+ × \d+ · [\d.]+ (KB|MB)/.test(big.out) && /Made to fit from PNG · 5000 × 3500/.test(big.text), big.text)
  await page.screenshot({ path: join(SHOTS, 'dialog-oversize-dark.png') })
  const up = await sendAndWait(page)
  check('…what went up is under the byte limit', up.size <= 1 << 20, `${up.size}`)
  check('…and the side limit', Math.max(up.w, up.h) <= MAX_SIDE, `${up.w}×${up.h}`)
  check('…aspect kept', Math.abs(up.w / up.h - 5000 / 3500) < 0.01, `${up.w}×${up.h}`)
  check('…a photo goes as JPEG or WebP', up.type === 'image/jpeg' || up.type === 'image/webp', up.type)

  // Few bytes but wider than the side: scaled down.
  const [wide] = await offer(page, [{ name: 'banner.png', type: 'image/png', w: 6000, h: 300 }])
  check('a picture wider than the side is fitted', wide?.state === 'ready' && /4096 × 205/.test(wide.out), wide?.out)
  await sendAndWait(page)

  // Transparent and over the limit: kept transparent.
  await setMax(page, 100 * 1024)
  await sleep(150)
  const [clear] = await offer(page, [{ name: 'sticker.png', type: 'image/png', w: 2000, h: 2000, alpha: true, noise: true }])
  check('a transparent picture over the limit is fitted', clear?.state === 'ready' && /Made to fit from PNG/.test(clear.text), clear?.text)
  const t = await sendAndWait(page)
  check('…and keeps its transparency', t.type !== 'image/jpeg' && t.corner < 255 && t.size <= 100 * 1024, JSON.stringify(t))
  await setMax(page, 1 << 20)
  await sleep(150)

  // The limit changes while the dialog is open: fitted again.
  const [first] = await offer(page, [{ name: 'live.jpg', type: 'image/jpeg', w: 1600, h: 1200, noise: true, quality: 0.95 }])
  await setMax(page, 150 * 1024)
  await page.waitForFunction(() => {
    const el = document.querySelector('.attach-dialog [data-attach-out]')
    return el && /KB$/.test(el.textContent) && parseInt(el.textContent.split('·').pop()) <= 150
  }, null, { timeout: 30000 })
  const second = await page.locator('.attach-dialog [data-attach-out]').textContent()
  check('an admin lowering the limit while the dialog is open re-fits the picture', first.out !== second, `${first.out} → ${second}`)
  const lowered = await sendAndWait(page)
  check('…and what goes up is under the new limit', lowered.size <= 150 * 1024, `${lowered.size}`)

  // A limit nothing fits: said, with the limit, and Send is off.
  await setMax(page, 300)
  await sleep(150)
  const [none] = await offer(page, [{ name: 'noise.png', type: 'image/png', w: 800, h: 800, noise: true }])
  check('a limit no size fits is refused with the limit', none?.state === 'error' && /does not fit the server’s 300 bytes limit/.test(none.text), none?.text)
  check('…and Send is off', await dialog(page).getByRole('button', { name: 'Send' }).isDisabled())
  await page.screenshot({ path: join(SHOTS, 'dialog-toosmall-dark.png') })
  await page.keyboard.press('Escape')
  await setMax(page, 4 << 20)
  check('limits: no page errors', errors.filter((e) => !/ERR_FILE_NOT_FOUND/.test(e)).length === 0, errors.slice(0, 3).join(' | '))
  await ctx.close()
}

// ── 3. Sending and receiving progress, both themes, desktop and phone ──────
for (const colorScheme of ['light', 'dark']) {
  for (const phone of [false, true]) {
    const tag = `${phone ? 'phone' : 'desktop'}-${colorScheme}`
    const { page, ctx, errors } = await joined({ colorScheme, ...(phone ? { width: 390, height: 844 } : {}) })
    await fake(page, () => window.__mumbleNeoFake.setBlobRate(400 * 1024))
    const sent0 = (await fake(page, () => window.__mumbleNeoFake.chatState())).sent.length

    // Sending: the item, its bar moving, then the message in its place.
    await offer(page, [{ name: 'beach.jpg', type: 'image/jpeg', w: 1800, h: 1200, noise: true, quality: 0.97 }])
    await dialog(page).locator('input.dlg-input').fill('from the trip')
    await dialog(page).getByRole('button', { name: 'Send' }).click()
    await dialog(page).waitFor({ state: 'detached', timeout: 5000 })
    const item = page.locator('[data-transfer=send]')
    await item.waitFor({ timeout: 3000 })
    const title = await item.locator('.conv-transfer__title').textContent()
    check(`${tag}: sending shows an inline item in the chat`, /^Sending beach\.jpg \([\d.]+ (KB|MB)\)$/.test(title), title)
    await page.waitForFunction(() => Number(document.querySelector('[data-transfer=send] [role=progressbar]')?.getAttribute('aria-valuenow')) >= 20, null, { timeout: 10000 })
    const v1 = Number(await item.locator('[role=progressbar]').getAttribute('aria-valuenow'))
    await page.screenshot({ path: join(SHOTS, `sending-${tag}.png`) })
    await sleep(600)
    const v2 = Number(await item.locator('[role=progressbar]').getAttribute('aria-valuenow'))
    check(`${tag}: …its bar moves with the bytes`, v2 > v1, `${v1} → ${v2}`)
    check(`${tag}: …with the bytes, speed and time left`, /of .* · \d+%/.test(await item.locator('.conv-transfer__detail').textContent()) && /remaining|Waiting/.test(await item.locator('.conv-transfer__sub').textContent()))
    await item.waitFor({ state: 'detached', timeout: 15000 })
    const sent = (await fake(page, () => window.__mumbleNeoFake.chatState())).sent
    check(`${tag}: …replaced by the message once sent`, sent.length === sent0 + 1 && sent.at(-1).message === 'from the trip' && sent.at(-1).attachments === 1, JSON.stringify(sent.at(-1)))
    await page.waitForFunction(() => [...document.querySelectorAll('.conv-msg')].some((m) => m.textContent.includes('from the trip') && m.querySelector('.conv-msg__attachments img')))

    // Cancel: nothing sent.
    await offer(page, [{ name: 'cancel-me.jpg', type: 'image/jpeg', w: 1800, h: 1200, noise: true, quality: 0.97 }])
    await dialog(page).getByRole('button', { name: 'Send' }).click()
    await item.waitFor({ timeout: 3000 })
    // The pictures above have their size (nothing moves the button while it is clicked).
    await page.waitForFunction(() => [...document.querySelectorAll('.conv-chat__log img')].every((i) => i.complete))
    await sleep(400)
    await item.getByRole('button', { name: /^Cancel sending/ }).click()
    await sleep(300)
    const afterCancel = (await fake(page, () => window.__mumbleNeoFake.chatState())).sent
    check(`${tag}: Cancel stops the upload and sends nothing`, (await item.count()) === 0 && afterCancel.length === sent0 + 1)

    // Refused: red, why, Try again sends it.
    await fake(page, () => window.__mumbleNeoFake.setBlobRate(2 << 20))
    await fake(page, () => window.__mumbleNeoFake.failNextAttachment('The server is out of space for attachments.'))
    await offer(page, [{ name: 'retry.png', type: 'image/png', w: 400, h: 300 }])
    await dialog(page).getByRole('button', { name: 'Send' }).click()
    await page.locator('[data-transfer=send][data-transfer-phase=failed]').waitFor({ timeout: 5000 })
    const failedText = await item.textContent()
    check(`${tag}: a refused upload says why, in red`, /out of space/.test(failedText) && (await item.locator('.v-progress--error').count()) === 1, failedText)
    await page.screenshot({ path: join(SHOTS, `failed-${tag}.png`) })
    await item.getByRole('button', { name: 'Try again' }).click()
    await item.waitFor({ state: 'detached', timeout: 10000 })
    check(`${tag}: …and Try again sends it`, (await fake(page, () => window.__mumbleNeoFake.chatState())).sent.length === sent0 + 2)

    // Receiving: Alice sends a picture; the item until it arrives.
    await fake(page, () => window.__mumbleNeoFake.setBlobRate(300 * 1024))
    let seed = colorScheme.length * 7 + (phone ? 3 : 0)
    const receive = () =>
      page.evaluate(async (seed) => {
        const c = document.createElement('canvas')
        c.width = 1600
        c.height = 1000
        const g = c.getContext('2d')
        const img = g.createImageData(1600, 1000)
        for (let i = 0; i < img.data.length; i++) img.data[i] = ((i + seed) * 2654435761) >>> 24
        g.putImageData(img, 0, 0)
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9))
        return window.__mumbleNeoFake.receiveImage(2, new Uint8Array(await blob.arrayBuffer()), 'image/jpeg', 'look at this')
      }, seed++)
    const hex = await receive()
    const rx = page.locator('[data-transfer=receive]').last()
    await rx.waitFor({ timeout: 3000 })
    await page.waitForFunction(() => Number(document.querySelector('[data-transfer=receive] [role=progressbar]')?.getAttribute('aria-valuenow')) >= 15, null, { timeout: 10000 })
    const rxTitle = await rx.locator('.conv-transfer__title').textContent()
    check(`${tag}: receiving says what and from whom`, rxTitle === `Receiving image-${hex.slice(0, 8)}.jpg from Alice`, rxTitle)
    check(`${tag}: …with the two monitors`, (await rx.locator('.conv-transfer__monitor').count()) === 2 && (await rx.locator('.conv-transfer__pkt').count()) > 0)
    const r1 = Number(await rx.locator('[role=progressbar]').getAttribute('aria-valuenow'))
    await page.screenshot({ path: join(SHOTS, `receiving-${tag}.png`) })
    await sleep(500)
    const r2 = Number(await rx.locator('[role=progressbar]').getAttribute('aria-valuenow'))
    check(`${tag}: …its bar moves with the bytes`, r2 > r1, `${r1} → ${r2}`)
    await page.waitForFunction(() => !document.querySelector('[data-transfer=receive]'), null, { timeout: 20000 })
    check(`${tag}: …and becomes the picture`, await page.evaluate(() => [...document.querySelectorAll('.conv-msg')].some((m) => m.textContent.includes('look at this') && m.querySelector('.conv-msg__attachments img'))))

    // Cancel a download, then Download.
    await receive()
    await rx.waitFor({ timeout: 3000 })
    await sleep(300)
    await rx.getByRole('button', { name: /^Cancel receiving/ }).click()
    const cancelled = page.locator('[data-transfer=cancelled]')
    await cancelled.waitFor({ timeout: 3000 })
    check(`${tag}: a cancelled download says so`, /You cancelled this picture from Alice/.test(await cancelled.textContent()))
    await cancelled.getByRole('button', { name: 'Download' }).click()
    await page.waitForFunction(() => !document.querySelector('[data-transfer=cancelled]') && !document.querySelector('[data-transfer=receive]'), null, { timeout: 20000 })
    check(`${tag}: …and Download fetches it`, (await page.locator('.conv-msg__attachments img').count()) >= 2)

    const ox = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    check(`${tag}: no horizontal overflow`, !ox)
    check(`${tag}: no page errors`, errors.filter((e) => !/ERR_FILE_NOT_FOUND/.test(e)).length === 0, errors.slice(0, 3).join(' | '))
    await ctx.close()
  }
}

// ── 4. The microphone information bar ──────────────────────────────────────
for (const colorScheme of ['light', 'dark']) {
  for (const phone of [false, true]) {
    const tag = `${phone ? 'phone' : 'desktop'}-${colorScheme}`
    const { page, ctx, errors } = await joined({ colorScheme, ...(phone ? { width: 390, height: 844 } : {}) })
    const bar = page.locator('.mic-bar')
    check(`${tag}: no bar while the microphone works`, (await bar.count()) === 0)

    // Refused (dismissed): the design's sentence and Try again.
    await fake(page, () => window.__mumbleNeoFake.failMic('denied', 'prompt'))
    await bar.waitFor({ timeout: 3000 })
    const text = await bar.textContent()
    check(`${tag}: refused, the bar says the browser has not granted microphone access`, /The browser has not granted microphone access\./.test(text), text)
    check(`${tag}: …how to fix it, and that listening goes on`, /Try again and allow it/.test(text) && /still listen and chat/.test(text), text)
    const box = await bar.boundingBox()
    check(`${tag}: …inside the window, full width`, box && box.width > (phone ? 300 : 600), JSON.stringify(box))
    await page.screenshot({ path: join(SHOTS, `micbar-${tag}.png`) })
    // Try again while it still fails: the bar stays.
    await bar.getByRole('button', { name: 'Try again' }).click()
    await sleep(200)
    check(`${tag}: Try again that fails keeps the bar`, (await bar.count()) === 1 && (await bar.getByRole('button', { name: 'Try again' }).isEnabled()))
    // Chat still works while it shows.
    const field = page.locator('.composer-input')
    await field.fill('can you read me?')
    await field.press('Enter')
    await sleep(150)
    check(`${tag}: chat works while the bar shows`, (await fake(page, () => window.__mumbleNeoFake.chatState())).sent.at(-1)?.message === 'can you read me?')
    // The browser would allow it now: Try again opens it and the bar goes.
    await fake(page, () => window.__mumbleNeoFake.failMic(null, 'prompt', false))
    check(`${tag}: …the bar stays until asked again`, (await bar.count()) === 1)
    await bar.getByRole('button', { name: 'Try again' }).click()
    await bar.waitFor({ state: 'detached', timeout: 3000 })
    check(`${tag}: Try again opens the microphone and the bar goes`, (await fake(page, () => window.__mumbleNeoFake.micStatus().state)) === 'open')

    // Refused for good: points at the site settings; the permission changing to allowed hides it by itself.
    await fake(page, () => window.__mumbleNeoFake.failMic('denied', 'denied'))
    await bar.waitFor({ timeout: 3000 })
    const forGood = await bar.textContent()
    check(`${tag}: refused for good, it says where to allow it`, phone ? /site settings/.test(forGood) : /address bar/.test(forGood), forGood)
    await fake(page, () => window.__mumbleNeoFake.setMicPermission('granted'))
    await bar.waitFor({ state: 'detached', timeout: 3000 })
    check(`${tag}: the permission turning to allowed opens the mic and hides the bar`, (await fake(page, () => window.__mumbleNeoFake.micStatus().state)) === 'open')

    // No device, in use.
    await fake(page, () => window.__mumbleNeoFake.failMic('no-device'))
    await bar.waitFor({ timeout: 3000 })
    check(`${tag}: no device says so`, /No microphone was found/.test(await bar.textContent()))
    await fake(page, () => window.__mumbleNeoFake.failMic('in-use'))
    await page.waitForFunction(() => /in use by another app/.test(document.querySelector('.mic-bar')?.textContent ?? ''), null, { timeout: 3000 })
    check(`${tag}: in use says so`, true)
    if (colorScheme === 'dark' && !phone) await page.screenshot({ path: join(SHOTS, `micbar-inuse-${tag}.png`) })
    await fake(page, () => window.__mumbleNeoFake.failMic(null))
    await bar.waitFor({ state: 'detached', timeout: 3000 })
    check(`${tag}: mic bar: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '))
    await ctx.close()
  }
}

await browser.close()
console.log(failures ? `transfers: ${failures} FAILED` : 'transfers: all checks passed')
process.exit(failures ? 1 : 0)
