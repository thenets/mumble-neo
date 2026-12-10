#!/usr/bin/env node
// Compiles the app into desktop/out/ (what electron-builder packages):
//
//   out/main.js            the main process (src/main.ts and what it imports)
//   out/preload.js         the main window's preload (sandboxed: one file)
//   out/share-preload.js   the share picker's preload
//   out/static/            picker.html, share.html, picker.css, and their
//                          scripts (src/picker.ts, src/share-ui.ts)
//   out/icons/             build/app-icons (tray, badges, the window icon)
//
// Type checking is separate (npm run typecheck); this only bundles.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'out')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'static'), { recursive: true })

// MUMBLE_NEO_DESKTOP_TEST_BUILD=1 (make desktop-dist, for a package the smoke
// suite drives through DESKTOP_APP) lets a packaged build honour test mode
// (src/testmode.ts). Release builds leave it unset.
const testBuild = process.env.MUMBLE_NEO_DESKTOP_TEST_BUILD === '1'
const common = {
  bundle: true,
  sourcemap: 'linked',
  logLevel: 'warning',
  target: 'chrome140',
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __NEO_TEST_BUILD__: JSON.stringify(testBuild) },
}

await Promise.all([
  // uiohook-napi stays a real module: it loads its native prebuild from beside itself.
  build({ ...common, entryPoints: [path.join(root, 'src/main.ts')], outfile: path.join(out, 'main.js'), platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'uiohook-napi'] }),
  build({ ...common, entryPoints: [path.join(root, 'src/preload.ts')], outfile: path.join(out, 'preload.js'), platform: 'node', format: 'cjs', external: ['electron'] }),
  build({ ...common, entryPoints: [path.join(root, 'src/share-preload.ts')], outfile: path.join(out, 'share-preload.js'), platform: 'node', format: 'cjs', external: ['electron'] }),
  build({ ...common, entryPoints: [path.join(root, 'src/picker.ts')], outfile: path.join(out, 'static/picker.js'), platform: 'browser', format: 'iife' }),
  build({ ...common, entryPoints: [path.join(root, 'src/share-ui.ts')], outfile: path.join(out, 'static/share.js'), platform: 'browser', format: 'iife' }),
])

fs.cpSync(path.join(root, 'static'), path.join(out, 'static'), { recursive: true })
fs.cpSync(path.join(root, 'build/app-icons'), path.join(out, 'icons'), { recursive: true })
console.log(`built ${pkg.productName} ${pkg.version}${testBuild ? ' (test build)' : ''} into ${path.relative(process.cwd(), out) || 'out'}`)
