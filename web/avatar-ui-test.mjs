/**
 * Avatar upload checks, against the fake engine (no server). The fake
 * refuses an avatar the way the server does (its types, its live
 * max_avatar_bytes, bytes that are not what they claim) and keeps what it
 * takes (window.__mumbleNeoFake.avatarUploads()), so every upload here is
 * decoded back and measured:
 *
 *   - the voice bar's Change profile photo… opens the avatar dialog on its
 *     crop with the picked file: a 6000×4000 JPEG (EXIF orientation 6) is
 *     opened small (1024 on its short side) and turned upright; the crop
 *     moves from the keyboard and zooms; the readout says what will be sent
 *     ("256 × 256 · WebP · 38 KB"); Upload sends a square in an allowed
 *     type under the limit, upright
 *   - a PNG with transparency keeps it (WebP); an SVG with only a viewBox is
 *     rasterised; BMP, ICO and GIF open; a HEIC file says the browser cannot open HEIC; a text
 *     file is not an image
 *   - the limit is live: lowered by an admin while the dialog is open, the
 *     output follows it; one no picture fits says so with the limit in KB;
 *     0 says the server takes no avatars, and Upload is off
 *   - screenshots of the crop dialog (dark and light) into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5327/ SHOTS=/some/dir node avatar-ui-test.mjs
 *   make avatar-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5327/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './avatar-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ALLOWED = ['image/png', 'image/jpeg', 'image/webp']

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

async function joined({ width = 1280, height = 900, colorScheme = 'dark' } = {}) {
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
  return { page, ctx, errors }
}

/** Insert an EXIF APP1 with an orientation right after a JPEG's SOI. */
function withOrientation(jpeg, o) {
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0])
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const len = body.length + 2
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, len >> 8, len & 0xff]), body, jpeg.subarray(2)])
}

/** A 24-bit BMP, w×h, a horizontal gradient. */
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

/** An ICO holding one PNG. */
function ico(png, size) {
  const head = Buffer.from([0, 0, 1, 0, 1, 0, size & 0xff, size & 0xff, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0])
  head.writeUInt32LE(png.length, 14)
  return Buffer.concat([head, png])
}

/** A 1×1 red GIF. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBADs=', 'base64')

/** Draw in the page and hand back the encoded bytes. */
async function drawn(page, { w, h, type, quality, kind }) {
  const b64 = await page.evaluate(
    async ({ w, h, type, quality, kind }) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      if (kind === 'halves') {
        // Stored top red, bottom blue, with noise so the file is a real photo's size.
        g.fillStyle = '#d02020'
        g.fillRect(0, 0, w, h / 2)
        g.fillStyle = '#2040d0'
        g.fillRect(0, h / 2, w, h / 2)
        const img = g.getImageData(0, 0, w, h)
        const d = img.data
        let s = 1
        for (let i = 0; i < d.length; i += 4) {
          s = (s * 1103515245 + 12345) & 0x7fffffff
          const n = (s >> 16) % 48
          d[i] = Math.min(255, d[i] + n)
          d[i + 1] = Math.min(255, d[i + 1] + n)
          d[i + 2] = Math.min(255, d[i + 2] + n)
        }
        g.putImageData(img, 0, 0)
      } else if (kind === 'confetti') {
        // Fine detail at every scale: what compresses worst.
        let s = 7
        const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
        for (let i = 0; i < 20000; i++) {
          g.fillStyle = `hsl(${rnd() * 360} 70% ${30 + rnd() * 40}%)`
          const r = 2 + rnd() * rnd() * 60
          g.fillRect(rnd() * w, rnd() * h, r, r)
        }
      } else {
        // A green disc on transparency.
        g.fillStyle = '#20a040'
        g.beginPath()
        g.arc(w / 2, h / 2, Math.min(w, h) * 0.3, 0, Math.PI * 2)
        g.fill()
      }
      const blob = await new Promise((r) => c.toBlob(r, type, quality))
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let s = ''
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(s)
    },
    { w, h, type, quality, kind },
  )
  return Buffer.from(b64, 'base64')
}

/** The last avatar the fake took, decoded: type, bytes, size, and a few pixels. */
const lastUpload = (page) =>
  page.evaluate(async () => {
    const all = window.__mumbleNeoFake.avatarUploads()
    const b = all[all.length - 1]
    if (!b) return null
    const bmp = await createImageBitmap(b)
    const c = document.createElement('canvas')
    c.width = bmp.width
    c.height = bmp.height
    const g = c.getContext('2d')
    g.drawImage(bmp, 0, 0)
    const px = (x, y) => [...g.getImageData(x, y, 1, 1).data]
    const m = Math.floor(bmp.height / 2)
    return { count: all.length, type: b.type, size: b.size, width: bmp.width, height: bmp.height, left: px(4, m), right: px(bmp.width - 5, m), corner: px(1, 1), centre: px(bmp.width >> 1, m) }
  })

const setLimit = (page, v) => page.evaluate((v) => window.__mumbleNeoFake.send({ type: 'serverConfigSet', changes: { maxAvatarBytes: v } }), v)

try {
  const { page: p, errors } = await joined()
  const bar = p.locator('footer[aria-label="Your voice"]')
  const photoBtn = bar.locator('button[aria-label="Your profile photo"]')
  const dialog = p.getByRole('dialog', { name: /avatar/i })
  const readout = dialog.locator('[data-avatar-readout]')
  const crop = dialog.locator('.avatar-crop')
  const upload = dialog.getByRole('button', { name: 'Upload' })
  const readoutSays = async (re, within = 15000) => {
    try {
      await p.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-avatar-readout]')?.textContent ?? ''), re.source, { timeout: within })
      return true
    } catch {
      return false
    }
  }

  // 1. The voice bar: a big, rotated JPEG.
  console.log('\n  a 6000×4000 JPEG from the voice bar')
  const bigJpeg = withOrientation(await drawn(p, { w: 6000, h: 4000, type: 'image/jpeg', quality: 0.95, kind: 'halves' }), 6)
  console.log(`     (generated ${(bigJpeg.length / 1048576).toFixed(1)} MB)`)
  await photoBtn.click()
  const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
  check('the picker takes any image', /image\/\*/.test(await p.locator('[data-photo-file]').getAttribute('accept')), await p.locator('[data-photo-file]').getAttribute('accept'))
  const t0 = Date.now()
  await chooser.setFiles({ name: 'holiday.jpg', mimeType: 'image/jpeg', buffer: bigJpeg })
  check('picking opens the avatar dialog (not a blind upload)', await dialog.waitFor({ timeout: 5000 }).then(() => true, () => false))
  await crop.waitFor({ timeout: 30000 })
  const opened = Date.now() - t0
  check('…on its crop, the photo opened', true, `${opened} ms`)
  const srcSize = await crop.getAttribute('data-source-size')
  check('the photo is opened small and upright (EXIF 6: portrait, 1024 short side)', srcSize === '1024x1536', srcSize)
  check('the crop view has focus (keyboard first)', await p.evaluate(() => document.activeElement?.classList.contains('avatar-crop-view')))
  check('the readout says what will be sent', await readoutSays(/^256 × 256 · WebP · [\d.]+ KB · limit 128 KB$/), await readout.textContent())
  const previews = await dialog.locator('.avatar-previews .conv-tile img').count()
  check('three previews at the app’s tile sizes show the result', previews === 3, String(previews))
  // Keyboard: zoom in, pan.
  const zoom = dialog.getByRole('slider', { name: 'Zoom' })
  await p.keyboard.press('+')
  await p.keyboard.press('+')
  const z = Number(await zoom.inputValue())
  check('+ zooms in', z > 1.2, String(z))
  await p.keyboard.press('-')
  await p.keyboard.press('-')
  check('- zooms back out', Number(await zoom.inputValue()) < 1.01, await zoom.inputValue())
  await sleep(400)
  await p.screenshot({ path: join(SHOTS, 'avatar-crop-dark.png') })
  await dialog.screenshot({ path: join(SHOTS, 'avatar-crop-dialog-dark.png') })
  await upload.click()
  await dialog.waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined)
  let u = await lastUpload(p)
  const limit = 128 << 10 // the fake's default
  check('Upload sends one avatar', u?.count === 1, JSON.stringify(u && { type: u.type, size: u.size }))
  check('…square, 256 px', u?.width === 256 && u?.height === 256, `${u?.width}×${u?.height}`)
  check('…in a type the server takes', ALLOWED.includes(u?.type), u?.type)
  check('…under max_avatar_bytes', u?.size > 0 && u?.size <= limit, `${u?.size} ≤ ${limit}`)
  const blue = (c) => c && c[2] > 150 && c[0] < 140
  const red = (c) => c && c[0] > 150 && c[2] < 140
  check('…upright: EXIF 6 puts the stored top (red) on the right', blue(u?.left) && red(u?.right), `${u?.left} / ${u?.right}`)
  check('the toast says so', (await p.locator('[data-toast=success]', { hasText: 'Avatar updated' }).count()) >= 1)
  check('the voice bar shows it', await bar.locator('.conv-footer__photo img').waitFor({ timeout: 5000 }).then(() => true, () => false))

  // 2. Settings path: the dialog's own picker; transparency, SVG, HEIC, text.
  console.log('\n  the dialog’s own picker: PNG with alpha, SVG, HEIC, text')
  const openDialog = async () => {
    await photoBtn.click()
    const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
    return fc
  }
  const pickInDialog = async (file) => {
    const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), dialog.getByRole('button', { name: /Choose (another )?image/ }).click()])
    await fc.setFiles(file)
  }
  const alphaPng = await drawn(p, { w: 900, h: 700, type: 'image/png', kind: 'disc' })
  await (await openDialog()).setFiles({ name: 'logo.png', mimeType: 'image/png', buffer: alphaPng })
  await crop.waitFor({ timeout: 10000 })
  check('a transparent PNG opens', (await crop.getAttribute('data-source-size')) === '900x700', await crop.getAttribute('data-source-size'))
  check('…and goes as WebP (it keeps alpha)', await readoutSays(/^256 × 256 · WebP/), await readout.textContent())
  await upload.click()
  await dialog.waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined)
  u = await lastUpload(p)
  check('…uploaded square, allowed, under the limit', u?.count === 2 && u.width === u.height && ALLOWED.includes(u.type) && u.size <= limit, JSON.stringify(u && { type: u.type, size: u.size, w: u.width }))
  check('…with its transparency kept', u?.corner?.[3] === 0 && u?.centre?.[3] === 255, `corner ${u?.corner} centre ${u?.centre}`)

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32"><rect width="48" height="32" fill="#e08a4a"/><circle cx="24" cy="16" r="12" fill="#23609e"/></svg>')
  await (await openDialog()).setFiles({ name: 'badge.svg', mimeType: 'image/svg+xml', buffer: svg })
  await crop.waitFor({ timeout: 10000 })
  const svgSize = await crop.getAttribute('data-source-size')
  check('an SVG (viewBox only) is rasterised at 1024 on its short side', svgSize === '1536x1024', svgSize)
  check('…and encodes', await readoutSays(/^256 × 256 · /), await readout.textContent())

  await pickInDialog({ name: 'IMG_0042.HEIC', mimeType: 'image/heic', buffer: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(2000, 7)]) })
  const err = dialog.locator('[data-avatar-error]')
  const heic = await err.waitFor({ timeout: 10000 }).then(() => err.textContent(), () => '')
  check('a HEIC file says the browser cannot open HEIC, and what to do', /cannot open HEIC images.*PNG or JPEG/.test(heic), heic)
  check('…keeping the picture already in the crop', (await crop.getAttribute('data-source-size')) === svgSize)
  await dialog.screenshot({ path: join(SHOTS, 'avatar-heic-message.png') })
  await pickInDialog({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('just some words') })
  const txt = await p.waitForFunction(() => /not an image/.test(document.querySelector('[data-avatar-error]')?.textContent ?? ''), null, { timeout: 10000 }).then(() => true, () => false)
  check('a text file is not an image', txt, await err.textContent())
  const opens = async (file, size) => {
    await pickInDialog(file)
    const ok = await p
      .waitForFunction((s) => document.querySelector('.avatar-crop')?.getAttribute('data-source-size') === s && !document.querySelector('[data-avatar-error]'), size, { timeout: 10000 })
      .then(() => true, () => false)
    return ok && (await readoutSays(/^\d+ × \d+ · (WebP|PNG|JPEG) · /))
  }
  check('a BMP opens and encodes', await opens({ name: 'scan.bmp', mimeType: 'image/bmp', buffer: bmp(300, 200) }, '300x200'), await readout.textContent())
  check('an ICO opens and encodes', await opens({ name: 'favicon.ico', mimeType: 'image/x-icon', buffer: ico(await drawn(p, { w: 64, h: 64, type: 'image/png', kind: 'disc' }), 64) }, '64x64'), await readout.textContent())
  check('a GIF opens (first frame), a tiny one at 32 px', (await opens({ name: 'dot.gif', mimeType: 'image/gif', buffer: GIF }, '1x1')) && /^32 × 32/.test(await readout.textContent()), await readout.textContent())

  // 3. The limit is live.
  console.log('\n  the limit is live')
  const confetti = await drawn(p, { w: 3000, h: 3000, type: 'image/jpeg', quality: 0.95, kind: 'confetti' })
  await pickInDialog({ name: 'confetti.jpg', mimeType: 'image/jpeg', buffer: confetti })
  await p.waitForFunction(() => document.querySelector('.avatar-crop')?.getAttribute('data-source-size') === '1024x1024', null, { timeout: 30000 })
  check('a detailed picture: 256 px WebP well over 3000 bytes', await readoutSays(/^256 × 256 · WebP · (\d{2,}|[4-9]\.\d) KB/), await readout.textContent())
  const r1 = await setLimit(p, 3000)
  check('an admin lowers max_avatar_bytes to 3000 bytes', r1?.ok !== false, JSON.stringify(r1))
  check('the readout follows the new limit', await readoutSays(/· [\d.]+ KB · limit 2.9 KB$/), await readout.textContent())
  await upload.click()
  await dialog.waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined)
  u = await lastUpload(p)
  check('the upload fits 3000 bytes, square and allowed (quality, then size, stepped down)', u?.count === 3 && u.size <= 3000 && u.width === u.height && ALLOWED.includes(u.type), JSON.stringify(u && { type: u.type, size: u.size, w: u.width }))
  await (await openDialog()).setFiles({ name: 'logo.png', mimeType: 'image/png', buffer: alphaPng })
  await crop.waitFor({ timeout: 10000 })
  await setLimit(p, 100)
  const tooSmall = await p
    .waitForFunction(() => /0.1 KB at most/.test(document.querySelector('.avatar-crop [role=alert]')?.textContent ?? ''), null, { timeout: 15000 })
    .then(() => true, () => false)
  check('a limit nothing fits says so, in KB', tooSmall, await dialog.locator('.avatar-crop [role=alert]').textContent().catch(() => ''))
  check('…and Upload is off', await upload.isDisabled())
  await setLimit(p, 0)
  const off = await dialog.getByText('This server does not accept avatars.').first().waitFor({ timeout: 5000 }).then(() => true, () => false)
  check('0: the server takes no avatars, said once', off && (await upload.isDisabled()))
  check('nothing more was sent', (await lastUpload(p))?.count === 3)
  await setLimit(p, 128 << 10)
  await p.keyboard.press('Escape')

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '))

  // 4. Screenshots: light.
  const l = await joined({ colorScheme: 'light' })
  await l.page.locator('button[aria-label="Your profile photo"]').click()
  const [fc] = await Promise.all([l.page.waitForEvent('filechooser', { timeout: 5000 }), l.page.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
  await fc.setFiles({ name: 'confetti.jpg', mimeType: 'image/jpeg', buffer: confetti })
  await l.page.locator('.avatar-crop').waitFor({ timeout: 30000 })
  await l.page.waitForFunction(() => /KB/.test(document.querySelector('[data-avatar-readout]')?.textContent ?? ''), null, { timeout: 15000 })
  await sleep(400)
  await l.page.getByRole('dialog', { name: /avatar/i }).screenshot({ path: join(SHOTS, 'avatar-crop-dialog-light.png') })
  await l.ctx.close()
} catch (e) {
  console.log(`  FAIL  ${e.stack ?? e}`)
  failures++
} finally {
  await browser.close()
}

console.log(failures ? `\navatar UI: ${failures} failed` : '\navatar UI: all checks passed')
process.exit(failures ? 1 : 0)
