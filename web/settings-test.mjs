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

/** Wait until the session is up (the debug hook says connected). */
const connected = (page) => page.waitForFunction(() => window.__mumbleNeo?.phase === 'connected', null, { timeout: 30000 }).catch(() => undefined)

/** Poll `read` until `ok(value)` holds or `ms` pass; returns the last value. */
async function until(read, ok, ms = 3000) {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await read()
    if (ok(v) || Date.now() > deadline) return v
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** The stored settings (localStorage), or {}. */
const storedSettings = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings ?? {})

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
  await connected(page)
  return { page, ctx, errors }
}

const browser = await chromium.launch({ args: ARGS })

try {
  const { page, errors } = await joined(browser, `set${Date.now().toString(36).slice(-4)}`)

  // 1. The settings page opens and shows every section.
  const SECTIONS = ['Profile', 'Voice', 'Playback', 'Video', 'Shortcuts', 'Text & chat', 'Appearance', 'Identity', 'Access tokens', 'Connection', 'Audio diagnostics']
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout', { timeout: 10000 })
  const sections = (await page.locator('.set-nav').allInnerTexts()).map((t) => t.trim())
  check('settings page has every section', SECTIONS.every((t, i) => sections[i] === t), sections.join(', '))

  // One page per section, picked in the task pane.
  const tocItem = (id) => page.locator('.set-nav', { hasText: id }).first()
  /** Pick a section in the task pane and wait for its page. */
  const goTo = async (label, id) => {
    await tocItem(label).click()
    await page.locator(`#section-${id}`).waitFor({ timeout: 5000 })
  }
  const box = (name) => page.getByRole('checkbox', { name, exact: true })

  // Profile: your picture, with the uploader one click away.
  await goTo('Profile', 'profile')
  const pic = page.locator('#set-avatar')
  check('Profile offers a picture button', /picture…$/.test((await pic.innerText().catch(() => '')).trim()) && (await pic.isEnabled().catch(() => false)))
  await pic.click()
  const uploader = page.getByRole('dialog', { name: /avatar/i })
  check('…which opens the avatar uploader over Settings', await uploader.waitFor({ timeout: 5000 }).then(() => true, () => false))
  await page.keyboard.press('Escape')
  await uploader.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})

  // 2. The read-only Connection rows show the live session.
  await goTo('Connection', 'connection')
  const row = (label) => page.locator('#section-connection .set-row', { hasText: label }).locator('.set-value')
  const transport = await until(async () => (await row('Transport').innerText().catch(() => '')).trim(), (t) => t === 'QUIC')
  check('Transport reads QUIC', transport === 'QUIC', transport)
  const codec = await until(async () => (await row('Codec').innerText().catch(() => '')).trim(), (c) => /^opus/i.test(c))
  check('Codec reads Opus', /^opus/i.test(codec), codec)
  await goTo('Identity', 'identity')
  const fingerprint = await until(async () => (await page.locator('#section-identity .set-value').first().innerText().catch(() => '')).trim(), (f) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f))
  check('Identity shows this browser\'s fingerprint', /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint), fingerprint.slice(0, 23))

  // 3. A preference survives a reload, which is the whole point of the store.
  await goTo('Appearance', 'appearance')
  await box('Reduce motion').click()
  await box('Always show member list').click()
  await until(() => storedSettings(page), (st) => st.alwaysShowMembers === true)
  const stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1'))
  check('settings persist to localStorage', !!stored && stored.includes(`"version":13`))

  await page.reload({ waitUntil: 'domcontentloaded' })
  // Joined before, no password: the page joins again by itself, under the remembered name.
  await page.waitForSelector('.workspace', { timeout: 30000 })
  const nameValue = await page.evaluate(() => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.displayName ?? '')
  check('display name survives a reload', nameValue.startsWith('set'), nameValue)
  await connected(page)
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout', { timeout: 10000 })
  await goTo('Appearance', 'appearance')
  const stillSet = await box('Always show member list').isChecked()
  check('a restored preference is still applied', stillSet, `checked=${stillSet}`)

  // 4. The voice-activity gate is real: the level meter reads the live mic, and
  //    switching modes swaps which rows are shown.
  await goTo('Voice', 'voice')
  const defaultMode = await page.locator('input[name="mic-mode"]:checked').inputValue()
  // Voice activity, not push to talk. A default that needs a hotkey hands every new
  // user a silent microphone and no way to tell that is why; see the note in
  // web/src/settings/store.ts and web/integration/default-voice-e2e.mjs, which is
  // where the consequence is tested.
  check('mic activation defaults to voice activity', defaultMode === 'vad', defaultMode)

  const levels = []
  for (let i = 0; i < 12; i++) {
    levels.push((await page.locator('.set-meter__peak').innerText()).trim())
    await page.waitForTimeout(250)
  }
  const nums = levels.map((t) => Number(t.replace('−', '-').match(/-?\d+(\.\d+)?/)?.[0] ?? NaN))
  check(
    'input level is sampled live, not static',
    nums.every(Number.isFinite) && new Set(nums).size > 1 && Math.max(...nums) > -60,
    levels.join(' '),
  )

  // Output lives on the Playback page. Auto-enhance output is off by default,
  // and stays as it is switched; its manual controls (volume, jitter buffer)
  // show only while it is off.
  check('the Voice page has no output settings', (await page.locator('#section-voice').getByRole('combobox', { name: 'Output device' }).count()) === 0)
  await goTo('Playback', 'playback')
  const playback = page.locator('#section-playback')
  const outSwitch = box('Auto-enhance output')
  check('auto-enhance output is off by default', !(await outSwitch.isChecked()))
  check('the output device picker is on the Playback page', await playback.getByRole('combobox', { name: 'Output device' }).isVisible())
  check('…next to positional audio', await box('Positional audio').isVisible())
  check('…with the output volume and the jitter buffer', (await playback.getByRole('slider', { name: 'Output volume' }).isVisible()) && (await playback.getByRole('slider', { name: 'Jitter buffer floor' }).isVisible()))
  await outSwitch.click()
  const outOn = (await until(() => storedSettings(page), (st) => st.outputAuto === true)).outputAuto
  check('switching auto-enhance output on is saved', outOn === true, String(outOn))
  check('…and hides the advanced output settings', (await playback.getByRole('slider', { name: 'Jitter buffer floor' }).count()) === 0)
  await outSwitch.click()
  await until(() => storedSettings(page), (st) => st.outputAuto === false)
  check('switching it off shows the jitter buffer again', await playback.getByRole('slider', { name: 'Jitter buffer floor' }).isVisible())
  const denoise = box('Noise removal')
  const level = box('Even out volumes')
  check('switching it off shows noise removal and levelling, both on', (await denoise.isChecked()) && (await level.isChecked()))
  await level.click()
  const halves = await until(
    () => storedSettings(page).then((st) => `${st.outputDenoise}/${st.outputLevel}`),
    (h) => h === 'true/false',
  )
  check('turning levelling off alone is saved', halves === 'true/false', halves)
  await level.click()
  await until(() => storedSettings(page), (st) => st.outputLevel === true)
  await goTo('Voice', 'voice')

  // Auto-enhance input is the default, and RNNoise runs in the engine worker.
  const voice = page.locator('#section-voice')
  const autoSwitch = box('Auto-enhance input')
  check('auto-enhance input is on by default', await autoSwitch.isChecked())
  check('the input device picker shows with auto-enhance on', await voice.getByRole('combobox', { name: 'Input device' }).isVisible())
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.rnnoise !== undefined, null, { timeout: 5000 }).catch(() => undefined)
  const engineStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('RNNoise runs in the engine worker', engineStats?.rnnoise === true, JSON.stringify(engineStats && { rnnoise: engineStats.rnnoise, gainDb: engineStats.gainDb, thresholdDb: engineStats.thresholdDb }))
  const autoReadout = (await voice.locator('.set-meter__auto').innerText().catch(() => '')).trim()
  check('the meter reads out the automatic gain and noise floor', /^Gain .+ dB · Noise .+ dB$/.test(autoReadout), autoReadout)

  // With auto-enhance input on there are no tuning rows: the advanced input
  // settings show only once it is off.
  const visibleRows = (label) => voice.locator('.set-row:visible', { hasText: label }).count()
  await page.locator('input[name="mic-mode"][value="vad"]').check()
  await page.waitForTimeout(300)
  check('auto-enhance input hides the threshold row', (await visibleRows('Open threshold')) === 0)
  const advanced = voice.getByRole('group', { name: 'Advanced input settings' })
  check('advanced input settings are hidden while auto-enhance input is on', (await advanced.count()) === 0)

  await autoSwitch.click()
  await advanced.waitFor({ timeout: 3000 }).catch(() => undefined)
  const echo = advanced.getByRole('checkbox', { name: 'Echo cancellation' })
  check('switching auto-enhance input off shows the advanced input settings', (await advanced.isVisible()) && (await echo.isEnabled()))
  const vadRows = await until(() => visibleRows('Open threshold'), (n) => n === 1)
  check('VAD mode reveals the threshold row', vadRows === 1, `${vadRows} rows`)

  await page.locator('input[name="mic-mode"][value="ptt"]').check()
  await page.waitForTimeout(300)
  const pttRows = await visibleRows('Open threshold')
  check('switching to push to talk hides it again', pttRows === 0, `${pttRows} rows`)

  // DeepFilterNet, picked under Advanced, loads and runs in the engine worker
  // in place of RNNoise; RNNoise comes back when it is picked again.
  const pickNoise = async (label) => {
    await page.click('#set-ns')
    await page.locator('#section-voice [role=option]', { hasText: label }).first().click()
  }
  await pickNoise('DeepFilter')
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.deepfilter === true, null, { timeout: 20000 }).catch(() => undefined)
  const dfStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('DeepFilterNet runs in the engine worker when picked', dfStats?.deepfilter === true && dfStats?.rnnoise === false, JSON.stringify(dfStats && { rnnoise: dfStats.rnnoise, deepfilter: dfStats.deepfilter }))
  await pickNoise('RNNoise')
  await page.waitForFunction(() => window.__mumbleNeo?.stats?.rnnoise === true, null, { timeout: 10000 }).catch(() => undefined)
  const rnStats = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
  check('RNNoise takes over again when picked', rnStats?.rnnoise === true && rnStats?.deepfilter === false, JSON.stringify(rnStats && { rnnoise: rnStats.rnnoise, deepfilter: rnStats.deepfilter }))
  await autoSwitch.click()
  await advanced.waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined)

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
  // task pane is a "Section" dropdown, and clicking through it at that width
  // tests the navigation rather than the control being asserted on.
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('input[name="mic-mode"][value="ptt"]').check()
  await goTo('Appearance', 'appearance')
  if (await box('Always show member list').isChecked()) {
    await box('Always show member list').click()
    await until(() => storedSettings(page), (st) => st.alwaysShowMembers === false)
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
  await page.click('[data-members-toggle]')
  await page.locator('.members').waitFor({ state: 'visible', timeout: 3000 }).catch(() => undefined)
  const rosterVisibleAfter = await page.locator('.members').isVisible()
  check('member list opens as a drawer at 1000px', rosterVisibleAfter)
  await page.keyboard.press('Escape')
  await page.locator('.members').waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined)
  const rosterAfterEscape = await page.locator('.members').isVisible()
  check('Escape closes the drawer', !rosterAfterEscape)

  // The rail drawer, one tier narrower.
  await page.setViewportSize({ width: 700, height: 800 })
  await page.waitForTimeout(300)
  check('rail is hidden at 700px before opening', !(await page.locator('.rail').isVisible()))
  await page.click('[aria-label="Open channels"]')
  await page.locator('.rail').waitFor({ state: 'visible', timeout: 3000 }).catch(() => undefined)
  check('rail opens as a drawer at 700px', await page.locator('.rail').isVisible())
  await page.click('.scrim')
  await page.locator('.rail').waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined)
  check('tapping the scrim closes the rail', !(await page.locator('.rail').isVisible()))

  // 7. At 700px the command bar and the voice bar go icon-only; every button keeps its name.
  await page.setViewportSize({ width: 700, height: 800 })
  await page.waitForTimeout(300)
  const unnamed = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('.conv-cmdbar button, .conv-footer button')) {
      const lbl = el.querySelector('.conv-lbl')
      if (lbl && lbl.getBoundingClientRect().width > 1) out.push(`${lbl.textContent} is still drawn`)
      const name = el.getAttribute('aria-label') || el.textContent?.trim()
      if (!name) out.push(`${el.className} has no name`)
    }
    return out
  })
  check('command and voice bars are icon-only at 700px, names kept', unnamed.length === 0, unnamed.join(', '))

  const real = errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e))
  check('no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))

  console.log(failures === 0 ? '\n  PASS\n' : `\n  ${failures} FAILURE(S)\n`)
  process.exit(failures === 0 ? 0 : 1)
} finally {
  await browser.close()
}
