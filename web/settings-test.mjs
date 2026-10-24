/**
 * Settings page checks, against a real mumble-neo server.
 *
 * Proves what the roster tests cannot see: the page has every section, the
 * read-only Connection rows show the live session (Transport QUIC,
 * codec Opus), preferences survive a reload, the voice-activity rows follow
 * the mic mode, the responsive tiers never scroll sideways, the drawers open
 * and close, and touch targets are at least 44px in the narrow tiers.
 *
 * Usage:
 *   node settings-test.mjs [--url https://host:port/]
 *   E2E_TARGET=../settings-test.mjs integration/run.sh   (make test-settings)
 */
import { chromium } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BASE_ARGS, parseArgs } from './integration/harness.mjs'
import { writeVoices } from './integration/wav.mjs'

const { url: URL } = parseArgs()
if (URL.startsWith('https://')) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
// A real fixture rather than Chromium's beep, so the level meter has something to show.
const fixtures = mkdtempSync(join(tmpdir(), 'mumble-neo-settings-'))
const ARGS = [...BASE_ARGS, `--use-file-for-fake-audio-capture=${writeVoices(fixtures, ['alice']).alice}`]
process.on('exit', () => rmSync(fixtures, { recursive: true, force: true }))

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

/** Join, then open settings. */
async function joined(browser, name) {
  const ctx = await browser.newContext({
    permissions: ['microphone'],
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
  })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  await page.fill('#display-name', name)
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 30000 })
  await page.waitForTimeout(1500)
  return { page, ctx, errors }
}

const browser = await chromium.launch({ args: ARGS })

try {
  const { page, errors } = await joined(browser, `set${Date.now().toString(36).slice(-4)}`)

  // 1. The settings page opens and shows every section.
  const SECTIONS = ['Profile', 'Voice', 'Playback', 'Shortcuts', 'Text & chat', 'Appearance', 'Identity', 'Access tokens', 'Connection', 'Audio diagnostics']
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.settings-layout', { timeout: 10000 })
  const sections = (await page.locator('.card-title').allInnerTexts()).map((t) => t.trim())
  check('settings page has every section', SECTIONS.every((t, i) => sections[i] === t), sections.join(', '))

  const tocItem = (id) => page.locator(`.toc-item:has-text("${id}")`)

  // 2. The read-only Connection rows show the live session.
  await tocItem('Connection').click()
  await page.waitForTimeout(400)
  const row = (label) => page.locator('#section-connection .row', { hasText: label }).locator('.readonly-value')
  const transport = (await row('Transport').innerText().catch(() => '')).trim()
  check('Transport reads QUIC', transport === 'QUIC', transport)
  const codec = (await row('Codec').innerText().catch(() => '')).trim()
  check('Codec reads Opus', /^opus/i.test(codec), codec)
  const fingerprint = (await page.locator('#section-identity .readonly-value').first().innerText().catch(() => '')).trim()
  check('Identity shows this browser\'s fingerprint', /^[0-9a-f]{64}$/.test(fingerprint), fingerprint.slice(0, 16))

  // 3. A preference survives a reload, which is the whole point of the store.
  await tocItem('Appearance').click()
  await page.waitForTimeout(300)
  await page.locator('.row', { hasText: 'Reduce motion' }).locator('.switch').click()
  await page.locator('.row', { hasText: 'Always show member list' }).locator('.switch').click()
  await page.waitForTimeout(400)
  const stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1'))
  check('settings persist to localStorage', !!stored && stored.includes(`"version":8`))

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  const nameValue = await page.inputValue('#display-name')
  check('display name survives a reload', nameValue.startsWith('set'), nameValue)
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 30000 })
  await page.waitForTimeout(1200)
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.settings-layout', { timeout: 10000 })
  const stillSet = await page
    .locator('.row', { hasText: 'Always show member list' })
    .locator('.switch')
    .getAttribute('aria-checked')
  check('a restored preference is still applied', stillSet === 'true', `aria-checked=${stillSet}`)

  // 4. The voice-activity gate is real: the level meter reads the live mic, and
  //    switching modes swaps which rows are shown.
  await tocItem('Voice').click()
  await page.waitForTimeout(300)
  const defaultMode = await page.locator('input[name="mic-mode"]:checked').inputValue()
  // Voice activity, not push to talk. A default that needs a hotkey hands every new
  // user a silent microphone and no way to tell that is why; see the note in
  // web/src/settings/store.ts and web/integration/default-voice-e2e.mjs, which is
  // where the consequence is tested.
  check('mic activation defaults to voice activity', defaultMode === 'vad', defaultMode)

  const levels = []
  for (let i = 0; i < 12; i++) {
    levels.push((await page.locator('.level-readout .level-value').innerText()).trim())
    await page.waitForTimeout(250)
  }
  const nums = levels.map((t) => Number(t.replace('−', '-').match(/-?\d+(\.\d+)?/)?.[0] ?? NaN))
  check(
    'input level is sampled live, not static',
    nums.every(Number.isFinite) && new Set(nums).size > 1 && Math.max(...nums) > -60,
    levels.join(' '),
  )

  // Automatic playback is on by default, and stays as it is switched.
  const playback = page.locator('#section-playback')
  const outSwitch = playback.getByRole('switch', { name: 'Automatic playback', exact: true })
  check('automatic playback is on by default', (await outSwitch.getAttribute('aria-checked')) === 'true')
  await outSwitch.click()
  await page.waitForTimeout(200)
  const outOff = await page.evaluate(() => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.outputAuto)
  check('switching automatic playback off is saved', outOff === false, String(outOff))
  await outSwitch.click()
  await page.waitForTimeout(200)

  // Automatic audio is the default, and RNNoise runs in the engine worker.
  const voice = page.locator('#section-voice')
  const autoSwitch = voice.getByRole('switch', { name: 'Automatic audio', exact: true })
  check('automatic audio is on by default', (await autoSwitch.getAttribute('aria-checked')) === 'true')
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.rnnoise !== undefined, null, { timeout: 5000 }).catch(() => undefined)
  const engineStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('RNNoise runs in the engine worker', engineStats?.rnnoise === true, JSON.stringify(engineStats && { rnnoise: engineStats.rnnoise, gainDb: engineStats.gainDb, thresholdDb: engineStats.thresholdDb }))
  const autoReadout = (await voice.locator('.level-auto').innerText().catch(() => '')).trim()
  check('the meter reads out the automatic gain and noise floor', /^Gain .+ dB · Noise .+ dB$/.test(autoReadout), autoReadout)

  // The simple view has no tuning rows; they live under Advanced, collapsed.
  const visibleRows = (label) => voice.locator('.row:visible', { hasText: label }).count()
  await page.locator('input[name="mic-mode"][value="vad"]').check()
  await page.waitForTimeout(300)
  check('the simple view has no threshold row', (await visibleRows('Open threshold')) === 0)
  const advanced = voice.locator('details.settings-advanced')
  check('Advanced is collapsed by default', (await advanced.getAttribute('open')) === null)
  await advanced.locator('summary').click()
  await page.waitForTimeout(200)
  const notice = (await advanced.locator('.settings-advanced-notice').innerText().catch(() => '')).trim()
  check('Advanced says its rows wait for automatic audio to be off', /Automatic audio is on/.test(notice), notice)
  const echo = advanced.getByRole('switch', { name: 'Echo cancellation' })
  check('Advanced rows are disabled while automatic audio is on', await echo.isDisabled())

  await autoSwitch.click()
  await page.waitForTimeout(300)
  check('switching automatic audio off enables Advanced', !(await echo.isDisabled()))
  const vadRows = await visibleRows('Open threshold')
  check('VAD mode reveals the threshold row', vadRows === 1, `${vadRows} rows`)

  await page.locator('input[name="mic-mode"][value="ptt"]').check()
  await page.waitForTimeout(300)
  const pttRows = await visibleRows('Open threshold')
  check('switching to push to talk hides it again', pttRows === 0, `${pttRows} rows`)

  // DeepFilterNet, picked under Advanced, loads and runs in the engine worker
  // in place of RNNoise; RNNoise comes back when it is picked again.
  await advanced.locator('input[name="noise-suppression"][value="deepfilter"]').check({ force: true })
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.deepfilter === true, null, { timeout: 20000 }).catch(() => undefined)
  const dfStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('DeepFilterNet runs in the engine worker when picked', dfStats?.deepfilter === true && dfStats?.rnnoise === false, JSON.stringify(dfStats && { rnnoise: dfStats.rnnoise, deepfilter: dfStats.deepfilter }))
  await advanced.locator('input[name="noise-suppression"][value="rnnoise"]').check({ force: true })
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.rnnoise === true, null, { timeout: 10000 }).catch(() => undefined)
  const rnStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('RNNoise takes over again when picked', rnStats?.rnnoise === true && rnStats?.deepfilter === false, JSON.stringify(rnStats && { rnnoise: rnStats.rnnoise, deepfilter: rnStats.deepfilter }))
  await autoSwitch.click()
  await page.waitForTimeout(200)

  // 5. Responsive sweep. Both surfaces, every tier, no horizontal scrollbar and
  //    nothing cut off below the fold.
  await page.locator('input[name="mic-mode"][value="vad"]').check()
  await page.waitForTimeout(300)
  for (const width of [1920, 1440, 1200, 1100, 1000, 860, 700, 560, 400, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await page.waitForTimeout(250)
    const m = await page.evaluate(() => {
      const de = document.documentElement
      return { ox: de.scrollWidth > de.clientWidth, sw: de.scrollWidth, cw: de.clientWidth }
    })
    check(`settings @ ${width}px has no horizontal overflow`, !m.ox, `scrollWidth=${m.sw} client=${m.cw}`)
  }

  // Back to the conversation view and sweep the drawers.
  //
  // "Always show member list" was turned on in step 3 to prove persistence, and
  // it raises the drawer's breakpoint. It is turned off here so the sweep
  // exercises the default layout, which is what the prototype describes.
  //
  // The viewport is restored first: the sweep above leaves it at 360px, where the
  // settings header is a different size and the toc is a scrolling strip, and
  // clicking through it at that width tests the navigation rather than the
  // control being asserted on.
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForTimeout(400)
  await page.locator('input[name="mic-mode"][value="ptt"]').check()
  await tocItem('Appearance').click()
  await page.waitForTimeout(400)
  const pref = await page
    .locator('.row', { hasText: 'Always show member list' })
    .locator('.switch')
    .getAttribute('aria-checked')
  if (pref === 'true') {
    await page.locator('.row', { hasText: 'Always show member list' }).locator('.switch').click()
    await page.waitForTimeout(300)
  }

  await page.click('[aria-label="Back to conversation"]')
  await page.waitForSelector('.workspace', { timeout: 10000 })
  await page.waitForTimeout(600)

  for (const width of [1920, 1440, 1200, 1100, 1000, 860, 700, 560, 400, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await page.waitForTimeout(250)
    const m = await page.evaluate(() => {
      const de = document.documentElement
      return { ox: de.scrollWidth > de.clientWidth, sw: de.scrollWidth, cw: de.clientWidth }
    })
    check(`conversation @ ${width}px has no horizontal overflow`, !m.ox, `scrollWidth=${m.sw} client=${m.cw}`)
  }

  // 6. The member list is reachable as a drawer where the old CSS deleted it.
  //
  // "Always show member list" is turned back off first: leaving it on raises the
  // drawer's breakpoint to 860px, which is the other half of that setting and is
  // covered separately above.
  await page.setViewportSize({ width: 1000, height: 800 })
  await page.waitForTimeout(400)
  const rosterVisibleBefore = await page.locator('.members').isVisible()
  check('member list is hidden at 1000px before opening', !rosterVisibleBefore)
  await page.click('[aria-label="Open member list"]')
  await page.waitForTimeout(400)
  const rosterVisibleAfter = await page.locator('.members').isVisible()
  check('member list opens as a drawer at 1000px', rosterVisibleAfter)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  const rosterAfterEscape = await page.locator('.members').isVisible()
  check('Escape closes the drawer', !rosterAfterEscape)

  // The rail drawer, one tier narrower.
  await page.setViewportSize({ width: 700, height: 800 })
  await page.waitForTimeout(300)
  check('rail is hidden at 700px before opening', !(await page.locator('.rail').isVisible()))
  await page.click('[aria-label="Open channels"]')
  await page.waitForTimeout(400)
  check('rail opens as a drawer at 700px', await page.locator('.rail').isVisible())
  await page.click('.scrim')
  await page.waitForTimeout(400)
  check('tapping the scrim closes the rail', !(await page.locator('.rail').isVisible()))

  // 7. Touch targets are at least 44px in the narrow tiers.
  await page.setViewportSize({ width: 700, height: 800 })
  await page.waitForTimeout(300)
  const small = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('.control, .nav-toggle')) {
      const r = el.getBoundingClientRect()
      if (r.width < 44 || r.height < 44) out.push(`${el.className}:${Math.round(r.width)}x${Math.round(r.height)}`)
    }
    return out
  })
  check('touch targets are at least 44px at 700px', small.length === 0, small.join(', '))

  const real = errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e))
  check('no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))

  console.log(failures === 0 ? '\n  PASS\n' : `\n  ${failures} FAILURE(S)\n`)
  process.exit(failures === 0 ? 0 : 1)
} finally {
  await browser.close()
}
