#!/usr/bin/env node
// Generates the iPhone app's icon (committed; run it again only to change
// it): `make ios-icons`, or `node ios/scripts/icons.mjs`.
//
// The art is the Android launcher's (android/scripts/icons.mjs) and the
// desktop app's (desktop/scripts/icons.mjs): the join screen's microphone
// (web/src/components/JoinScreen.tsx MIC_PATH) on the aurora sky, here in one
// full-bleed square, since iOS rounds the corners itself:
//
//   ios/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png   1024 px, opaque
//   ios/Resources/Assets.xcassets/AppIcon.appiconset/Contents.json one universal size
//
// Rendered by Playwright's Chromium, as the other icons are, and taken as a
// JPEG, then made a PNG with sips (macOS): the App Store refuses an icon with
// an alpha channel, and Chromium's PNGs always have one. Playwright comes
// from web/node_modules (`make web/node_modules`), or PLAYWRIGHT_FROM=<a dir
// with node_modules/playwright>.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const assets = path.join(root, 'ios/Resources/Assets.xcassets')
const iconset = path.join(assets, 'AppIcon.appiconset')
const from = process.env.PLAYWRIGHT_FROM ? path.resolve(process.env.PLAYWRIGHT_FROM) : path.join(root, 'web')
const { chromium } = createRequire(path.join(from, 'package.json'))('playwright')

const MIC_PATH = 'M20 10.5a3.4 3.4 0 0 0-3.4 3.4v6.2a3.4 3.4 0 0 0 6.8 0v-6.2a3.4 3.4 0 0 0-3.4-3.4zM13.8 19.2a6.2 6.2 0 0 0 12.4 0M20 25.4v3.8M16.6 29.2h6.8'
const PX = 1024

// The Android layers' 108x108 viewBox, both in one picture; the mic is a
// little larger (scale 3.2: ~56% of the side), as the whole square shows.
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" width="${PX}" height="${PX}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2=".35" y2="1">
      <stop offset="0" stop-color="#0a4560"/><stop offset=".5" stop-color="#0b3d3a"/><stop offset="1" stop-color="#062538"/>
    </linearGradient>
    <radialGradient id="aurora1" cx=".2" cy=".75" r=".6"><stop offset="0" stop-color="#76e2a0" stop-opacity=".55"/><stop offset="1" stop-color="#76e2a0" stop-opacity="0"/></radialGradient>
    <radialGradient id="aurora2" cx=".9" cy=".05" r=".7"><stop offset="0" stop-color="#4ca8e8" stop-opacity=".8"/><stop offset="1" stop-color="#4ca8e8" stop-opacity="0"/></radialGradient>
    <linearGradient id="shine" x1="0" y1="0" x2=".6" y2=".8"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".42" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="108" height="108" fill="url(#sky)"/>
  <rect width="108" height="108" fill="url(#aurora1)"/>
  <rect width="108" height="108" fill="url(#aurora2)"/>
  <rect width="108" height="108" fill="url(#shine)"/>
  <g transform="translate(54 54) scale(3.2) translate(-20 -19.85)">
    <path d="${MIC_PATH}" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`

fs.mkdirSync(iconset, { recursive: true })
const png = path.join(iconset, 'AppIcon.png')
const jpeg = path.join(iconset, 'AppIcon.tmp.jpg')
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.setViewportSize({ width: PX, height: PX })
  await page.setContent(`<html><body style="margin:0">${icon}</body></html>`)
  await page.locator('svg').screenshot({ path: jpeg, type: 'jpeg', quality: 90 })
} finally {
  await browser.close()
}
execFileSync('sips', ['-s', 'format', 'png', jpeg, '--out', png], { stdio: 'ignore' })
fs.unlinkSync(jpeg)
console.log(`${path.relative(root, png)} (${PX}px)`)

const json = (o) => JSON.stringify(o, null, 2) + '\n'
fs.writeFileSync(path.join(assets, 'Contents.json'), json({ info: { author: 'xcode', version: 1 } }))
fs.writeFileSync(
  path.join(iconset, 'Contents.json'),
  json({
    images: [{ filename: 'AppIcon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
    info: { author: 'xcode', version: 1 },
  }),
)
console.log(path.relative(root, path.join(iconset, 'Contents.json')))
