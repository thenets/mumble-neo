/**
 * Avatar uploads against a real server: what the client encodes is what the
 * server takes (its types, its sniffing of the bytes, its live
 * max_avatar_bytes).
 *
 *   1. A (the admin) picks a 6000×4000 JPEG from the voice bar; the avatar
 *      dialog opens on its crop; Upload: the server accepts it, and B sees
 *      A's picture (fetched from the server).
 *   2. A lowers the avatar limit to 3 KB in Settings > Administration >
 *      Server settings; a transparent PNG is fitted under it (still
 *      transparent), and so is the photo, a size down; the server accepts
 *      both.
 *
 * Usage: E2E_TARGET=avatar-e2e.mjs web/integration/run.sh   (make e2e-avatar)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''

/** Poll `fn` until it returns truthy (or `within` ms pass); resolves the last value. */
async function until(fn, within = 10000, every = 200) {
  const end = Date.now() + within
  let v
  while (Date.now() < end) {
    v = await fn().catch(() => undefined)
    if (v) return v
    await sleep(every)
  }
  return v
}

/** Draw in the page and hand back the encoded bytes. */
async function drawn(page, { w, h, type, kind }) {
  const b64 = await page.evaluate(
    async ({ w, h, type, kind }) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      let s = 7
      const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
      if (kind === 'confetti') {
        for (let i = 0; i < 20000; i++) {
          g.fillStyle = `hsl(${rnd() * 360} 70% ${30 + rnd() * 40}%)`
          const r = 2 + rnd() * rnd() * 60
          g.fillRect(rnd() * w, rnd() * h, r, r)
        }
      } else {
        g.fillStyle = '#20a040'
        g.beginPath()
        g.arc(w / 2, h / 2, Math.min(w, h) * 0.3, 0, Math.PI * 2)
        g.fill()
      }
      const blob = await new Promise((r) => c.toBlob(r, type, 0.95))
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let out = ''
      for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(out)
    },
    { w, h, type, kind },
  )
  return Buffer.from(b64, 'base64')
}

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  if (!TOKEN) {
    console.error('SKIP: no E2E_ADMIN_TOKEN; run avatar-e2e through web/integration/run.sh (it reads the token from the server log)')
    process.exit(2)
  }
  console.log(`avatar test against ${h.url}`)

  const aName = `admin${RUN}`
  const a = await h.join({ name: aName, adminToken: TOKEN })
  const b = await h.join({ name: `guest${RUN}` })
  const p = a.page
  const dialog = p.getByRole('dialog', { name: /avatar/i })
  const readout = dialog.locator('[data-avatar-readout]')
  const pick = async (file) => {
    await p.locator('footer[aria-label="Your voice"] button[aria-label="Your profile photo"]').click()
    const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
    await fc.setFiles(file)
    await dialog.locator('.avatar-crop').waitFor({ timeout: 30000 })
    return until(async () => {
      const t = (await readout.textContent()) ?? ''
      return /^\d+ × \d+ · /.test(t) ? t : ''
    }, 20000)
  }
  const accepted = async () => {
    const ok = await p
      .locator('[data-toast=success]', { hasText: 'Avatar updated' })
      .last()
      .waitFor({ timeout: 15000 })
      .then(() => true, () => false)
    const err = await p.locator('[data-toast=error]').allInnerTexts()
    return { ok, err: err.join(' | ') }
  }
  const aSession = await until(() => b.page.evaluate((n) => window.mumbleNeo?.getUsers().find((u) => u.name === n)?.session, aName))

  // 1.
  console.log('\n  a 6000×4000 JPEG, at the default limit')
  const jpeg = await drawn(p, { w: 6000, h: 4000, type: 'image/jpeg', kind: 'confetti' })
  const r1 = await pick({ name: 'big.jpg', mimeType: 'image/jpeg', buffer: jpeg })
  h.check('the dialog opens on the crop and says what it will send', /^256 × 256 · WebP · [\d.]+ KB · limit 128 KB$/.test(r1 ?? ''), r1)
  await dialog.getByRole('button', { name: 'Upload' }).click()
  const u1 = await accepted()
  h.check('the server accepts it', u1.ok && !u1.err, u1.err)
  const bSees = await until(() => b.page.locator(`.members [data-member-session="${aSession}"] img`).count(), 15000)
  h.check("B sees A's picture, fetched from the server", !!bSees)

  // 2.
  console.log('\n  the limit lowered to 3 KB, live')
  await p.click('[aria-label="Settings"]')
  await p.waitForSelector('.set-layout', { timeout: 10000 })
  await p.locator('.set-nav', { hasText: 'Server settings' }).first().click()
  await p.locator('#ss-av').fill('3')
  await p.locator('.set-footer button', { hasText: 'Apply' }).click()
  const applied = await until(async () => p.locator('.set-footer button', { hasText: 'Apply' }).isDisabled(), 10000)
  h.check('A applies max_avatar_bytes = 3 KB', !!applied)
  // Admin pages close with Close; the Settings pages with Done.
  await p.locator('.set-footer button', { hasText: 'Close' }).click()
  await p.waitForSelector('.workspace', { timeout: 10000 })
  const png = await drawn(p, { w: 1600, h: 1200, type: 'image/png', kind: 'disc' })
  const r2 = await pick({ name: 'logo.png', mimeType: 'image/png', buffer: png })
  const kb = Number(/· ([\d.]+) KB · limit 3 KB$/.exec(r2 ?? '')?.[1])
  h.check('the dialog fits it under 3 KB, keeping its transparency (WebP or PNG)', kb > 0 && kb <= 3 && /· (WebP|PNG) ·/.test(r2 ?? ''), r2)
  await dialog.getByRole('button', { name: 'Upload' }).click()
  const u2 = await accepted()
  h.check('the server accepts it too', u2.ok && !u2.err, u2.err)
  const jpeg2 = await pick({ name: 'big.jpg', mimeType: 'image/jpeg', buffer: jpeg })
  const kb2 = Number(/· ([\d.]+) KB · limit 3 KB$/.exec(jpeg2 ?? '')?.[1])
  h.check('the detailed photo is stepped down under 3 KB', kb2 > 0 && kb2 <= 3, jpeg2)
  await dialog.getByRole('button', { name: 'Upload' }).click()
  const u3 = await accepted()
  h.check('…and the server accepts it', u3.ok && !u3.err, u3.err)

  const errs = h.pageErrors(/WebTransport|connection|closed|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('Avatars: any picture in, fitted to what the server takes, and it takes it.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
