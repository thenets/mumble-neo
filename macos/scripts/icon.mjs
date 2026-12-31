#!/usr/bin/env node
// Packs the shared app icon into macos/Resources/AppIcon.icns (committed; run
// it again after `make app-icons`): `node macos/scripts/icon.mjs`, on a Mac.
//
// The pictures are the ones in design/icons/icon.icns, repacked by Apple's
// iconutil: that file keeps 16 and 32 px as PNGs in the icp4 and icp5 slots,
// which iconutil itself reads back as noise, and has no 128 and 256 pt Retina
// entries.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, 'macos/Resources/AppIcon.icns')

// Every entry is a 4-byte type, a length that counts its own 8-byte header,
// and a PNG, whose width is at byte 16.
const icns = fs.readFileSync(path.join(root, 'design/icons/icon.icns'))
const pngs = {}
for (let at = 8; at < icns.length; at += icns.readUInt32BE(at + 4)) {
  const png = icns.subarray(at + 8, at + icns.readUInt32BE(at + 4))
  pngs[png.readUInt32BE(16)] = png
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-icon-'))
try {
  const iconset = path.join(tmp, 'AppIcon.iconset')
  fs.mkdirSync(iconset)
  for (const pt of [16, 32, 128, 256, 512]) {
    for (const x of [1, 2]) {
      if (!pngs[pt * x]) throw new Error(`design/icons/icon.icns has no ${pt * x} px picture`)
      fs.writeFileSync(path.join(iconset, `icon_${pt}x${pt}${x === 2 ? '@2x' : ''}.png`), pngs[pt * x])
    }
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', out], { stdio: 'inherit' })
} finally {
  fs.rmSync(tmp, { recursive: true })
}
console.log(path.relative(root, out))
