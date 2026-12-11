#!/usr/bin/env node
// Generates the apps' shared icons into design/icons/ (committed; run this
// again only to change them): `make app-icons`, or `node design/icons/icons.mjs`.
//
//   icon.svg              the source: the join screen's logo (web/src/components/
//                         JoinScreen.tsx MIC_PATH on the aurora glass tile, join.css)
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
// draw the same art; desktop-tauri/icons is the Tauri app's own set (its tray/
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

const out = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(out, '../..')
const from = process.env.PLAYWRIGHT_FROM ? path.resolve(process.env.PLAYWRIGHT_FROM) : path.join(root, 'web')
const { chromium } = createRequire(path.join(from, 'package.json'))('playwright')
fs.mkdirSync(path.join(out, 'app-icons'), { recursive: true })

// The join screen's microphone (a 40x40 viewBox).
const MIC_PATH = 'M20 10.5a3.4 3.4 0 0 0-3.4 3.4v6.2a3.4 3.4 0 0 0 6.8 0v-6.2a3.4 3.4 0 0 0-3.4-3.4zM13.8 19.2a6.2 6.2 0 0 0 12.4 0M20 25.4v3.8M16.6 29.2h6.8'

/** The app icon on a 1024 canvas; `dot` adds a status dot, `grey` the offline look. */
function iconSvg({ dot = null, grey = false, small = false } = {}) {
  // Small renders (tray, 16-32 px) get a heavier stroke and no inner bevel.
  const stroke = small ? 2.6 : 1.7
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <linearGradient id="frame" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#aadcff"/><stop offset=".55" stop-color="#3c8cdc"/><stop offset="1" stop-color="#6ebeff"/>
    </linearGradient>
    <linearGradient id="sky" x1="0" y1="0" x2=".35" y2="1">
      <stop offset="0" stop-color="#0a4560"/><stop offset=".5" stop-color="#0b3d3a"/><stop offset="1" stop-color="#062538"/>
    </linearGradient>
    <radialGradient id="aurora1" cx=".2" cy=".75" r=".6"><stop offset="0" stop-color="#76e2a0" stop-opacity=".55"/><stop offset="1" stop-color="#76e2a0" stop-opacity="0"/></radialGradient>
    <radialGradient id="aurora2" cx=".9" cy=".05" r=".7"><stop offset="0" stop-color="#4ca8e8" stop-opacity=".8"/><stop offset="1" stop-color="#4ca8e8" stop-opacity="0"/></radialGradient>
    <linearGradient id="shine" x1="0" y1="0" x2=".6" y2=".8"><stop offset="0" stop-color="#fff" stop-opacity=".32"/><stop offset=".42" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <filter id="grey"><feColorMatrix type="saturate" values="0.1"/><feComponentTransfer><feFuncA type="linear" slope=".85"/></feComponentTransfer></filter>
  </defs>
  <g ${grey ? 'filter="url(#grey)"' : ''}>
    <rect x="40" y="40" width="944" height="944" rx="200" fill="url(#frame)"/>
    <rect x="84" y="84" width="856" height="856" rx="160" fill="url(#sky)"/>
    <rect x="84" y="84" width="856" height="856" rx="160" fill="url(#aurora1)"/>
    <rect x="84" y="84" width="856" height="856" rx="160" fill="url(#aurora2)"/>
    ${small ? '' : '<rect x="84" y="84" width="856" height="856" rx="160" fill="url(#shine)"/>'}
    <rect x="84" y="84" width="856" height="856" rx="160" fill="none" stroke="#fff" stroke-opacity=".3" stroke-width="6"/>
    <g transform="translate(512 512) scale(${small ? 30 : 26}) translate(-20 -20)">
      <path d="${MIC_PATH}" fill="none" stroke="#fff" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </g>
  ${dot ? `<circle cx="790" cy="790" r="210" fill="${dot}" stroke="#062538" stroke-width="56"/>` : ''}
</svg>`
}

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
