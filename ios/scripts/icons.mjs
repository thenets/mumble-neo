#!/usr/bin/env node
// Generates the iPhone and Watch apps' icon and the join screen's logo
// (committed; run it again only to change them): `make ios-icons`, or
// `node ios/scripts/icons.mjs`.
//
// The art is the shared logo (design/icons/art.mjs): the glass microphone on
// the blue tile, here in one full-bleed square, since iOS and watchOS (and the
// join screen's own clip shape) round the corners themselves:
//
//   ios/Resources/Assets.xcassets/AppIcon.appiconset   1024 px, opaque
//   ios/Watch/Assets.xcassets/AppIcon.appiconset       the same picture
//   ios/Resources/Assets.xcassets/Logo.imageset        72 pt at 2x and 3x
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
import { glassMark, placeMark, tile, tileDefs } from '../../design/icons/art.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const from = process.env.PLAYWRIGHT_FROM ? path.resolve(process.env.PLAYWRIGHT_FROM) : path.join(root, 'web')
const { chromium } = createRequire(path.join(from, 'package.json'))('playwright')

const SIDE = 1024
// The shared icon's mark, grown with the tile (944 there, the whole side here).
const scale = (5.95 * SIDE) / 944

const icon = (px) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIDE} ${SIDE}" width="${px}" height="${px}" style="display:block">
  <defs>${tileDefs()}</defs>
  ${tile({ x: 0, y: 0, size: SIDE, rx: 0, edge: false })}
  ${placeMark(glassMark(), { scale })}
</svg>`

const browser = await chromium.launch()
const page = await browser.newPage()

/** Writes the picture as an opaque PNG of `px` pixels. */
async function render(png, px) {
  const jpeg = png.replace(/\.png$/, '.tmp.jpg')
  await page.setViewportSize({ width: px, height: px })
  await page.setContent(`<html><body style="margin:0">${icon(px)}</body></html>`)
  await page.screenshot({ path: jpeg, type: 'jpeg', quality: 100 })
  execFileSync('sips', ['-s', 'format', 'png', jpeg, '--out', png], { stdio: 'ignore' })
  fs.unlinkSync(jpeg)
  console.log(`${path.relative(root, png)} (${px}px)`)
}

const info = { author: 'xcode', version: 1 }
function json(file, o) {
  fs.writeFileSync(file, JSON.stringify(o, null, 2) + '\n')
  console.log(path.relative(root, file))
}

try {
  for (const [dir, platform] of [['ios/Resources', 'ios'], ['ios/Watch', 'watchos']]) {
    const assets = path.join(root, dir, 'Assets.xcassets')
    const iconset = path.join(assets, 'AppIcon.appiconset')
    fs.mkdirSync(iconset, { recursive: true })
    await render(path.join(iconset, 'AppIcon.png'), SIDE)
    json(path.join(assets, 'Contents.json'), { info })
    json(path.join(iconset, 'Contents.json'), {
      images: [{ filename: 'AppIcon.png', idiom: 'universal', platform, size: '1024x1024' }],
      info,
    })
  }

  // The join screen's logo (ios/Sources/Join/JoinScreen.swift).
  const logo = path.join(root, 'ios/Resources/Assets.xcassets/Logo.imageset')
  fs.mkdirSync(logo, { recursive: true })
  for (const x of [2, 3]) await render(path.join(logo, `Logo@${x}x.png`), 72 * x)
  json(path.join(logo, 'Contents.json'), {
    images: [2, 3].map((x) => ({ filename: `Logo@${x}x.png`, idiom: 'universal', scale: `${x}x` })),
    info,
  })
} finally {
  await browser.close()
}
