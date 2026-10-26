// Drives /vista-lab.html in headless Chromium: no console errors, the menu
// and dropdown keyboard models end to end (open, move, choose, Escape, Tab,
// outside click, focus return), the caption close button, the speaking ring,
// the glass leak painting (and clearing under reduced motion), measured
// control sizes, content centred in buttons, caption buttons and tabs (also
// when a screen resizes them), the darker glass of dark windows; then every
// window again with the themes swapped (?swap: each primitive in the other
// theme). Saves screenshots of every window, in both themes, to compare with
// the design mocks.
//
//   LAB_URL=http://192.168.1.10:5293/vista-lab.html SHOTS=/some/dir node src/vista/lab/check.mjs

import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const URL = process.env.LAB_URL ?? 'http://127.0.0.1:5293/vista-lab.html'
const SHOTS = process.env.SHOTS ?? './lab-shots'
mkdirSync(SHOTS, { recursive: true })

const failures = []
const check = (ok, msg, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}${detail !== undefined ? ` (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''}`)
  if (!ok) failures.push(msg)
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } })
const page = await ctx.newPage()
const errors = []
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`)
})
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
/**
 * Wait (up to 5 s) for the glass leak's first scan to paint and for every
 * finite transition and animation to end: what a fixed 1.5 s was for.
 */
const settled = () =>
  page
    .waitForFunction(() => {
      const painted = [...document.querySelectorAll('.v-glass__leak')].some((e) => (e.style.background || '').includes('radial-gradient'))
      const moving = document.getAnimations().some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
      return painted && !moving
    }, null, { polling: 50, timeout: 5000 })
    .catch(() => undefined)

await page.goto(URL)
await page.waitForSelector('[data-lab=dark-window]')
await page.evaluate(() => document.fonts.ready)
// Stop the speaking simulation so screenshots are stable; speaking on.
await page.uncheck('[data-lab=cycle]')
await page.check('[data-lab=speaking]')
await settled() // first glass-leak scan, transitions

// Every blue gloss button (the phone's Connect and Send) has white text, in
// whichever theme it sits: the light theme's black button text is unreadable
// on the blue.
const blueText = () =>
  page.locator('.v-btn--blue').evaluateAll((els) =>
    els.map((el) => `${el.closest('.v-light, .v-dark')?.classList.contains('v-light') ? 'light' : 'dark'}:${getComputedStyle(el).color}`),
  )
const checkBlue = async (when) => {
  const seen = await blueText()
  check(seen.length > 0 && seen.every((c) => c.endsWith('rgb(255, 255, 255)')), `blue gloss buttons have white text (${when})`, seen)
  return seen
}
const blueThemes = new Set((await checkBlue('as drawn')).map((c) => c.split(':')[0]))

const active = () => page.evaluate(() => {
  const a = document.activeElement
  return a ? `${a.getAttribute('role') ?? a.tagName.toLowerCase()}:${(a.textContent ?? '').trim().slice(0, 40)}` : ''
})

console.log('measured sizes:')
const sizes = await page.evaluate(() => {
  const r = (sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const b = el.getBoundingClientRect()
    return [Math.round(b.width), Math.round(b.height)]
  }
  return {
    min: r('[data-lab=dark-window] .v-cap--min'),
    max: r('[data-lab=dark-window] .v-cap--max'),
    close: r('[data-lab=dark-window] .v-cap--close'),
    cmdbar: r('[data-lab=dark-window] .v-cmdbar'),
    cancel: [...document.querySelectorAll('[data-lab=light-window] .v-btn')].filter((b) => b.textContent === 'Cancel').map((b) => {
      const x = b.getBoundingClientRect()
      return [Math.round(x.width), Math.round(x.height)]
    })[0],
    progress: r('[data-lab=light-window] .v-progress'),
    busy: r('.v-busy'),
    roundbtn: r('[data-lab=roundbtn]'),
    playorb: r('[data-lab=playorb]'),
    ctlbar: r('[data-lab=viewer-controls] .v-ctlbar'),
    bluebar: r('[data-lab=viewer-controls] .v-cmdbar--blue'),
    font: getComputedStyle(document.querySelector('[data-lab=light-window] .v-btn')).fontFamily,
    fontLoaded: document.fonts.check('12px "Open Sans"'),
  }
})
check(String(sizes.min) === '25,17' && String(sizes.max) === '25,17' && String(sizes.close) === '43,17', 'caption buttons are 25 / 25 / 43 × 17', sizes)
check(sizes.cmdbar?.[1] === 30, 'command bar is 30px tall', sizes.cmdbar)
check(sizes.cancel?.[0] === 73 && sizes.cancel?.[1] === 21, 'light push button is 73 × 21', sizes.cancel)
check(sizes.progress?.[1] === 15, 'progress bar is 15px tall', sizes.progress)
check(String(sizes.busy) === '22,22', 'busy ring is 22px', sizes.busy)
check(String(sizes.roundbtn) === '32,32' && String(sizes.playorb) === '48,48', 'control bar buttons are 32px, the play orb 48px', { round: sizes.roundbtn, orb: sizes.playorb })
check(sizes.ctlbar?.[1] === 64 && sizes.bluebar?.[1] === 30, 'control bar is 64px tall, the blue strip 30px', { ctl: sizes.ctlbar, strip: sizes.bluebar })
check(sizes.fontLoaded, 'Open Sans (vendored) is loaded', sizes.font)

console.log('media transport bar (dark):')
const wmp = await page.evaluate(() => {
  const bar = document.querySelector('[data-lab=wmpbar]')
  const r = (el) => {
    const b = el.getBoundingClientRect()
    return [Math.round(b.width * 2) / 2, Math.round(b.height * 2) / 2]
  }
  return {
    bar: r(bar)[1],
    rig: r(bar.querySelector('.v-wmpbar__rig')),
    orb: r(bar.querySelector('.v-wmporb')),
    lobe: r(bar.querySelector('.v-wmplobe')),
    glyph: r(bar.querySelector('.v-wmpglyph')),
    lobeFill: getComputedStyle(bar.querySelector('.v-wmplobe .gf')).fill,
  }
})
check(wmp.bar === 76 && String(wmp.rig) === '607,75', 'the bar is 75px plus its border, the rig 607px', wmp)
check(String(wmp.orb) === '70,70' && String(wmp.lobe) === '70,37' && String(wmp.glyph) === '28,26', 'orb 70px, lobes 70 × 37, glyphs 28 × 26', wmp)
check(wmp.lobeFill.includes('v-wmp-lobe'), 'the lobe glyphs take the WmpDefs gradient', wmp.lobeFill)
await page.locator('[data-lab=wmpbar]').screenshot({ path: `${SHOTS}/wmpbar.png` })

console.log('glass leak:')
const leak = () => page.$$eval('.v-glass__leak', (els) => els.map((e) => e.style.background || ''))
const painted = await leak()
check(painted.some((b) => b.includes('radial-gradient')), 'a frame shows colour leaking from its content', painted.map((b) => b.slice(0, 50)))

console.log('glass by theme:')
const glass = (sel) =>
  page.locator(sel).evaluate((el) => ({
    dark: el.classList.contains('v-glass--dark'),
    client: el.querySelector('.v-glass__client')?.classList.contains('v-dark') ? 'dark' : 'light',
    blur: getComputedStyle(el).backdropFilter,
    title: getComputedStyle(el.querySelector('.v-glass__title')).color,
  }))
const dg = await glass('[data-lab=dark-window]')
const lg = await glass('[data-lab=light-window]')
check(dg.dark && dg.client === 'dark' && dg.blur.includes('brightness(0.78)'), 'a dark window has the darker glass', dg)
check(dg.title === 'rgb(242, 246, 250)', 'and a light title', dg.title)
check(!lg.dark && lg.client === 'light' && !lg.blur.includes('brightness(0.78)') && lg.title === 'rgb(0, 0, 0)', 'a light window keeps the light glass', lg)

console.log('screenshots:')
for (const [name, sel] of [
  ['dark-window', '[data-lab=dark-window]'],
  ['light-window', '[data-lab=light-window]'],
  ['phone', '[data-lab=phone]'],
  ['dialog', '[data-lab=dialog]'],
  ['viewer-controls', '[data-lab=viewer-controls]'],
]) {
  await page.locator(sel).screenshot({ path: `${SHOTS}/${name}.png` })
  console.log(`  ${SHOTS}/${name}.png`)
}
await page.screenshot({ path: `${SHOTS}/page.png`, fullPage: true })

console.log('menu (dark, opens up, checkboxes):')
const ae = page.locator('[data-lab=ae-menu]')
await ae.focus()
await page.keyboard.press('Enter')
const menu = page.locator('[role=menu][aria-label=Auto-enhance]')
check(await menu.isVisible(), 'Enter opens the menu')
check((await ae.getAttribute('aria-expanded')) === 'true', 'button says expanded')
check((await active()).startsWith('menuitemcheckbox:Input'), 'focus on the first item', await active())
const box = await menu.boundingBox()
const btn = await ae.boundingBox()
check(box && btn && box.y + box.height <= btn.y, 'it opened above the button', { menu: box?.y, button: btn?.y })
await page.waitForTimeout(200)
await page.screenshot({ path: `${SHOTS}/menu-dark.png`, clip: { x: btn.x - 20, y: box.y - 20, width: 360, height: box.height + btn.height + 50 } })
await page.keyboard.press('ArrowDown')
check((await active()).startsWith('menuitemcheckbox:Output'), 'ArrowDown moves to Output', await active())
const before = await page.locator('[role=menuitemcheckbox]', { hasText: 'Output' }).getAttribute('aria-checked')
await page.keyboard.press(' ')
const after = await page.locator('[role=menuitemcheckbox]', { hasText: 'Output' }).getAttribute('aria-checked')
check(before === 'false' && after === 'true', 'Space toggles the checkbox item', { before, after })
check(await menu.isVisible(), 'and the menu stays open')
await page.keyboard.press('ArrowDown')
check((await active()).startsWith('menuitemcheckbox:Input'), 'ArrowDown wraps to the first', await active())
await page.keyboard.press('End')
check((await active()).startsWith('menuitemcheckbox:Output'), 'End goes to the last', await active())
await page.keyboard.press('Escape')
check(!(await menu.isVisible()), 'Escape closes')
check((await active()).includes('Auto-enhance'), 'focus back on the button', await active())
await page.keyboard.press('ArrowUp')
check((await active()).startsWith('menuitemcheckbox:Output'), 'ArrowUp on the button opens on the last item', await active())
await page.keyboard.press('Tab')
check(!(await menu.isVisible()), 'Tab closes')
check((await active()).includes('Share screen'), 'and focus moves on past the button', await active())

console.log('menu (dark, plain items, outside click):')
const server = page.locator('[data-lab=server-menu]')
await server.click()
const sm = page.locator('[role=menu][aria-label=Server]')
check(await sm.isVisible(), 'click opens it')
await page.waitForTimeout(150)
const sb = await server.boundingBox()
await page.screenshot({ path: `${SHOTS}/menu-cmdbar.png`, clip: { x: sb.x - 10, y: sb.y - 10, width: 260, height: 170 } })
await page.keyboard.press('ArrowDown')
await page.keyboard.press('ArrowDown')
check((await active()).includes('Ban list'), 'disabled items are focusable', await active())
await page.keyboard.press('Enter')
check(await sm.isVisible(), 'but Enter does not activate them')
await page.keyboard.press('d')
check((await active()).includes('Disconnect'), 'type-ahead jumps to Disconnect', await active())
await page.keyboard.press('Enter')
check(!(await sm.isVisible()), 'Enter on an item closes the menu')
check((await page.textContent('[data-lab=log]')) === 'Disconnect', 'and runs it')
check((await active()).includes('Server'), 'focus returns to the button', await active())
await server.click()
await page.mouse.click(5, 500)
check(!(await sm.isVisible()), 'a click outside closes it')

console.log('menu (light, radio items):')
await page.click('[data-lab=view-menu]')
const vm = page.locator('[role=menu][aria-label=View]')
await page.waitForTimeout(150)
const vb = await page.locator('[data-lab=view-menu]').boundingBox()
await page.screenshot({ path: `${SHOTS}/menu-light.png`, clip: { x: vb.x - 10, y: vb.y - 10, width: 260, height: 140 } })
await page.keyboard.press('ArrowDown')
await page.keyboard.press('Enter')
check((await page.locator('[role=menuitemradio]', { hasText: 'Tiles' }).getAttribute('aria-checked')) === 'true', 'Enter checks the radio item')
check((await page.locator('[role=menuitemradio]', { hasText: 'Details' }).getAttribute('aria-checked')) === 'false', 'and unchecks the other')
await page.keyboard.press('Escape')
check(!(await vm.isVisible()), 'Escape closes')

console.log('dropdown (light, listbox):')
const ns = page.locator('#l-ns')
check((await ns.getAttribute('role')) === 'combobox', 'the button is a combobox')
const name = await ns.evaluate((el) => {
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(' ')
  return ids.map((id) => document.getElementById(id)?.textContent?.trim()).join(' ')
})
check(name === 'Noise suppression:', 'labelled by its visible label', name)
await ns.focus()
await page.keyboard.press('ArrowDown')
const lb = page.locator(`#${await ns.getAttribute('aria-controls')}`)
check(await lb.isVisible(), 'ArrowDown opens the listbox')
check((await active()).startsWith('combobox'), 'focus stays on the button')
const activeOpt = async () => ns.evaluate((el) => document.getElementById(el.getAttribute('aria-activedescendant') ?? '')?.textContent ?? '')
check((await activeOpt()).startsWith('RNNoise'), 'the selected option is highlighted', await activeOpt())
await page.keyboard.press('ArrowDown')
check((await activeOpt()).startsWith('DeepFilter'), 'ArrowDown moves the highlight', await activeOpt())
await page.waitForTimeout(150)
const nb = await ns.boundingBox()
await page.screenshot({ path: `${SHOTS}/select-light.png`, clip: { x: nb.x - 140, y: nb.y - 10, width: 380, height: 150 } })
await page.keyboard.press('Escape')
check(!(await lb.isVisible()), 'Escape closes')
check((await ns.textContent()) === 'RNNoise', 'without choosing', await ns.textContent())
await page.keyboard.press('ArrowDown')
await page.keyboard.press('End')
await page.keyboard.press('Enter')
check((await ns.textContent()) === 'Off', 'End + Enter chooses the last option', await ns.textContent())
check(!(await lb.isVisible()), 'and closes')
await page.keyboard.press('b')
check(await lb.isVisible() && (await activeOpt()) === 'Browser', 'a letter opens on the matching option', await activeOpt())
await page.keyboard.press('Tab')
check((await ns.textContent()) === 'Browser', 'Tab chooses it', await ns.textContent())
check(!(await active()).startsWith('combobox'), 'and moves focus on', await active())
await ns.click()
await page.locator(`#${await ns.getAttribute('aria-controls')} [role=option]`, { hasText: 'RNNoise' }).click()
check((await ns.textContent()) === 'RNNoise', 'a click on an option chooses it', await ns.textContent())
check((await active()).startsWith('combobox'), 'focus stayed on the button', await active())

console.log('dropdown (dark, disabled option, flips up near the bottom):')
const dev = page.locator('#d-dev')
await dev.click()
for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown')
const devOpt = await dev.evaluate((el) => document.getElementById(el.getAttribute('aria-activedescendant') ?? '')?.textContent ?? '')
check(devOpt.startsWith('Webcam'), 'arrows skip the disabled option', devOpt)
await page.waitForTimeout(150)
const db = await dev.boundingBox()
await page.screenshot({ path: `${SHOTS}/select-dark.png`, clip: { x: db.x - 10, y: db.y - 10, width: 380, height: 170 } })
await page.keyboard.press('Escape')

console.log('caption close button:')
await page.click('[data-lab=dialog] .v-cap--close')
check((await page.textContent('[data-lab=closed]'))?.includes('1 times'), 'close runs onClose')
check((await page.locator('[data-lab=dark-window] .v-cap--min').getAttribute('aria-hidden')) === 'true', 'captions without a handler are hidden from assistive tech')
const darkName = await page.locator('[data-lab=dark-window]').evaluate((el) => document.getElementById(el.getAttribute('aria-labelledby') ?? '')?.textContent)
check(darkName === 'Mumble Neo — Squad A', 'the window is labelled by its title', darkName)

console.log('speaking ring:')
const ring = () => page.locator('[data-lab=dark-window] .lab-people .v-tile').first().evaluate((el) => getComputedStyle(el).borderTopColor)
check((await ring()) === 'rgb(59, 165, 93)', 'speaking: green border', await ring())
await page.uncheck('[data-lab=speaking]')
const dur = await page.locator('[data-lab=dark-window] .lab-people .v-tile').first().evaluate((el) => getComputedStyle(el).transitionDuration)
check(dur.startsWith('0.6s'), 'it fades out over .6s', dur)
await page.waitForTimeout(800)
check((await ring()) !== 'rgb(59, 165, 93)', 'not speaking: no green', await ring())

console.log('phone:')
await page.click('[data-lab=phone] [aria-label=Channels]')
await page.waitForTimeout(400)
await page.locator('[data-lab=phone]').screenshot({ path: `${SHOTS}/phone-drawer.png` })
await page.click('[data-lab=phone] .v-scrim', { position: { x: 370, y: 300 } })
const pressed = page.locator('[data-lab=phone] .v-dock__item', { hasText: 'Mute' })
await pressed.click()
check((await page.locator('[data-lab=phone] .v-dock__item[aria-pressed=true]').count()) === 1, 'a dock toggle reports aria-pressed')
await page.waitForTimeout(300)
await page.locator('[data-lab=phone] .lab-phone-dock').screenshot({ path: `${SHOTS}/dock.png` })

console.log('content centred (labels and icons, within 1px):')
// Screens resize these primitives (a phone dialog's 52×24 close button, a
// 30px touch tab); the content must stay in the middle at any size.
const offCentre = (sel, size) =>
  page.evaluate(
    ([sel, size]) => {
      const out = []
      for (const el of document.querySelectorAll(sel)) {
        const saved = el.getAttribute('style')
        if (size) Object.assign(el.style, size)
        const b = el.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(el)
        const c = range.getBoundingClientRect()
        // A tab has no bottom border, a caption button no top one: centre in the box between them.
        const top = b.top + (el.classList.contains('v-tab') ? 1 : 0)
        const bottom = b.bottom - (el.classList.contains('v-cap') ? 1 : 0)
        const dx = c.left + c.width / 2 - (b.left + b.width / 2)
        const dy = c.top + c.height / 2 - (top + bottom) / 2
        if (saved === null) el.removeAttribute('style')
        else el.setAttribute('style', saved)
        if (b.width && (Math.abs(dx) > 1 || Math.abs(dy) > 1)) out.push(`${el.className} ${(el.textContent || el.getAttribute('aria-label') || '').trim()}: dx ${dx.toFixed(1)} dy ${dy.toFixed(1)}`)
      }
      return out
    },
    [sel, size],
  )
let off = await offCentre('[data-lab=phone] .v-dock__item, [data-lab=phone] .v-btn--touch, [data-lab=phone] .v-orbbtn')
check(off.length === 0, 'phone: dock segments, touch buttons and orbs', off)
off = await offCentre('.v-cap')
check(off.length === 0, 'caption buttons', off)
off = await offCentre('.v-cap--close', { width: '52px', height: '24px' })
check(off.length === 0, 'a taller close button (a phone dialog: 52 × 24)', off)
off = await offCentre('.v-tab')
check(off.length === 0, 'tabs', off)
off = await offCentre('.v-tab', { height: '30px', fontSize: '15px' })
check(off.length === 0, 'taller tabs with touch type (30px, 15px)', off)

console.log('reduced motion:')
await page.emulateMedia({ reducedMotion: 'reduce' })
await page.waitForFunction(() => [...document.querySelectorAll('.v-glass__leak')].every((e) => !e.style.background || e.style.background === 'none'), null, { polling: 50, timeout: 3000 }).catch(() => undefined)
check((await leak()).every((b) => b === '' || b === 'none'), 'the glass leak clears', (await leak()).map((b) => b.slice(0, 30)))
const anim = await page.evaluate(() => getComputedStyle(document.querySelector('.v-wallpaper__streak')).animationName)
check(anim === 'none', 'the wallpaper streaks stop', anim)
const pulse = await page.evaluate(() => getComputedStyle(document.querySelector('.v-btn--default')).animationName)
check(pulse === 'none', 'the default button stops pulsing', pulse)

console.log('themes swapped (?swap):')
await page.emulateMedia({ reducedMotion: 'no-preference' })
const swapped = new globalThis.URL(URL)
swapped.searchParams.set('swap', '1')
await page.goto(swapped.href)
await page.waitForSelector('[data-lab=dark-window]')
await page.evaluate(() => document.fonts.ready)
await page.uncheck('[data-lab=cycle]')
await page.check('[data-lab=speaking]')
await settled()
const sdg = await glass('[data-lab=dark-window]')
const slg = await glass('[data-lab=light-window]')
check(!sdg.dark && sdg.client === 'light', 'the conversation-style window is light', sdg)
check(slg.dark && slg.client === 'dark' && slg.blur.includes('brightness(0.78)'), 'the settings-style window is dark, on the darker glass', slg)
check((await page.locator('[data-lab=phone]').getAttribute('class'))?.includes('v-light'), 'the phone is light')
check((await ring()) === 'rgb(46, 139, 74)', 'speaking on light: the deeper green border', await ring())
const lightDock = await page.locator('[data-lab=phone] .v-dock__item').first().evaluate((el) => getComputedStyle(el).color)
check(lightDock === 'rgb(0, 0, 0)', 'the light dock has dark labels', lightDock)
for (const c of await checkBlue('themes swapped')) blueThemes.add(c.split(':')[0])
check(blueThemes.has('light') && blueThemes.has('dark'), 'the blue gloss buttons were checked in both themes', [...blueThemes])
for (const [name, sel] of [
  ['dark-window', '[data-lab=dark-window]'],
  ['light-window', '[data-lab=light-window]'],
  ['phone', '[data-lab=phone]'],
  ['dialog', '[data-lab=dialog]'],
]) {
  await page.locator(sel).screenshot({ path: `${SHOTS}/${name}-swapped.png` })
  console.log(`  ${SHOTS}/${name}-swapped.png`)
}
await page.click('[data-lab=server-menu]')
await page.waitForTimeout(150)
const ssb = await page.locator('[data-lab=server-menu]').boundingBox()
await page.screenshot({ path: `${SHOTS}/menu-cmdbar-light.png`, clip: { x: ssb.x - 10, y: ssb.y - 10, width: 260, height: 170 } })
await page.keyboard.press('Escape')
await page.screenshot({ path: `${SHOTS}/page-swapped.png`, fullPage: true })

check(errors.length === 0, 'no console errors or warnings', errors)
await browser.close()
if (failures.length) {
  console.log(`\nvista-lab: ${failures.length} FAILED`)
  process.exit(1)
}
console.log(`\nvista-lab: all checks passed; screenshots in ${SHOTS}`)
