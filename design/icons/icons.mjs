#!/usr/bin/env node
// Generates the apps' shared icons into design/icons/ (committed; run this
// again only to change them): `make app-icons`, or `node design/icons/icons.mjs`.
//
//   art.mjs               the source: the glass microphone on the blue tile
//   icon.svg              the app icon, written from art.mjs
//   icon.png              512x512: the Linux app (Flatpak, AppImage), dist.toml
//   icon.ico              16-256 px, Windows (PNG entries)
//   icon.icns             16-1024 px, macOS (PNG entries)
//   app-icons/            what the apps load at run time:
//     icon.png            the window icon and the Tauri picker's logo (256)
//     tray-<state>.png    the tray icon per state (offline, idle, talking, muted,
//                         deafened): the Windows and Linux apps
//     badge-<n>.png       a taskbar overlay for 1-9 and 9+ unread
//
// The Android and iOS icons (android/scripts/icons.mjs, ios/scripts/icons.mjs)
// draw the same art, from art.mjs; desktop-tauri/icons is the Tauri app's own set (its tray/
// icons are copies of app-icons/).
//
// Rendered by Playwright's Chromium, so it draws exactly what a browser would;
// ICO and ICNS are written here (both just wrap PNGs). Playwright comes from
// web/node_modules (`make web/node_modules`), or PLAYWRIGHT_FROM=<a dir with
// node_modules/playwright>.

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { iconSvg } from './art.mjs'

const out = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(out, '../..')
const from = process.env.PLAYWRIGHT_FROM ? path.resolve(process.env.PLAYWRIGHT_FROM) : path.join(root, 'web')
const { chromium } = createRequire(path.join(from, 'package.json'))('playwright')
fs.mkdirSync(path.join(out, 'app-icons'), { recursive: true })

function badgeSvg(label) {
  const size = label.length > 1 ? 300 : 380
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <circle cx="512" cy="512" r="480" fill="#e5383b" stroke="#fff" stroke-width="48"/>
  <text x="512" y="512" dy=".36em" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="700" font-size="${size * 1.6}" fill="#fff">${label}</text>
</svg>`
}

const browser = await chromium.launch()
const page = await browser.newPage()

async function render(svg, px) {
  await page.setViewportSize({ width: px, height: px })
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('width="1024" height="1024"', `width="${px}" height="${px}"`)}</body></html>`)
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: px, height: px } })
}

const main = iconSvg()
fs.writeFileSync(path.join(out, 'icon.svg'), main)
const pngs = {}
for (const px of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) pngs[px] = await render(px <= 32 ? iconSvg({ small: true }) : main, px)
fs.writeFileSync(path.join(out, 'icon.png'), pngs[512])
fs.writeFileSync(path.join(out, 'app-icons', 'icon.png'), pngs[256])

// ICO: a directory of PNG entries (Windows Vista and later read them).
{
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const head = Buffer.alloc(6 + 16 * sizes.length)
  head.writeUInt16LE(0, 0)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(sizes.length, 4)
  let offset = head.length
  sizes.forEach((px, i) => {
    const e = 6 + 16 * i
    head.writeUInt8(px >= 256 ? 0 : px, e)
    head.writeUInt8(px >= 256 ? 0 : px, e + 1)
    head.writeUInt16LE(1, e + 4) // planes
    head.writeUInt16LE(32, e + 6) // bits per pixel
    head.writeUInt32LE(pngs[px].length, e + 8)
    head.writeUInt32LE(offset, e + 12)
    offset += pngs[px].length
  })
  fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([head, ...sizes.map((px) => pngs[px])]))
}

// ICNS: "icns" + length, then typed PNG chunks.
{
  const types = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64]]
  const chunks = types.map(([t, px]) => {
    const h = Buffer.alloc(8)
    h.write(t, 0, 'ascii')
    h.writeUInt32BE(8 + pngs[px].length, 4)
    return Buffer.concat([h, pngs[px]])
  })
  const total = 8 + chunks.reduce((n, c) => n + c.length, 0)
  const h = Buffer.alloc(8)
  h.write('icns', 0, 'ascii')
  h.writeUInt32BE(total, 4)
  fs.writeFileSync(path.join(out, 'icon.icns'), Buffer.concat([h, ...chunks]))
}

// Tray: 32 px (the platforms scale it; @2x for macOS and HiDPI).
const STATES = { offline: { grey: true }, idle: {}, talking: { dot: '#3ddc84' }, muted: { dot: '#f5a623' }, deafened: { dot: '#e5383b' } }
for (const [name, opts] of Object.entries(STATES)) {
  fs.writeFileSync(path.join(out, 'app-icons', `tray-${name}.png`), await render(iconSvg({ ...opts, small: true }), 32))
  fs.writeFileSync(path.join(out, 'app-icons', `tray-${name}@2x.png`), await render(iconSvg({ ...opts, small: true }), 64))
}
for (const n of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '9plus']) {
  fs.writeFileSync(path.join(out, 'app-icons', `badge-${n}.png`), await render(badgeSvg(n === '9plus' ? '9+' : n), 32))
}

await browser.close()
console.log(`icons written to ${path.relative(process.cwd(), out) || '.'}`)
