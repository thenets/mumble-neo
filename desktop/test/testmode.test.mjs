/**
 * Test mode (src/testmode.ts) is for the smoke suite only: a released build
 * must not turn it on because of an environment variable, since in test mode
 * the app trusts any self-signed certificate without asking.
 *
 * src/testmode.ts is bundled here as the app's build does (scripts/build.mjs,
 * with its __NEO_TEST_BUILD__ define) and run against a stub `electron`
 * whose app.isPackaged the test picks, once per case, so the module's
 * load-time decision is made afresh each time. No Electron, no server.
 *
 * Usage: cd desktop && node --test test/   (make desktop-test runs it first)
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function bundle(testBuild) {
  const r = await build({
    entryPoints: [path.join(desktop, 'src/testmode.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    logLevel: 'silent',
    define: { __NEO_TEST_BUILD__: JSON.stringify(testBuild) },
  })
  return r.outputFiles[0].text
}
const releaseBuild = await bundle(false)
const testBuild = await bundle(true)

/** Loads the bundled module as the app would, with this env and app.isPackaged. */
function load(code, { packaged, env }) {
  const g = {}
  const module = { exports: {} }
  const electron = { app: { isPackaged: packaged } }
  const req = (name) => {
    if (name === 'electron') return electron
    throw new Error(`unexpected require(${name})`)
  }
  new Function('require', 'module', 'exports', 'process', 'globalThis', code)(req, module, module.exports, { env }, g)
  return { mod: module.exports, hook: g.__neoTest }
}

const ON = { MUMBLE_NEO_DESKTOP_TEST: '1', MUMBLE_NEO_DESKTOP_TEST_TOFU: 'accept' }

test('a packaged release build ignores MUMBLE_NEO_DESKTOP_TEST: it asks about certificates', () => {
  const { mod, hook } = load(releaseBuild, { packaged: true, env: ON })
  assert.equal(mod.TEST, false)
  assert.equal(mod.testTofuAnswer(), null, 'null: the real trust-on-first-use dialog is shown')
  assert.equal(hook, undefined, 'no __neoTest hook')
})

test('an unpackaged run with MUMBLE_NEO_DESKTOP_TEST=1 is in test mode (the smoke suite)', () => {
  const { mod, hook } = load(releaseBuild, { packaged: false, env: ON })
  assert.equal(mod.TEST, true)
  assert.equal(mod.testTofuAnswer(), true)
  assert.ok(hook && Array.isArray(hook.events))
  assert.equal(load(releaseBuild, { packaged: false, env: { ...ON, MUMBLE_NEO_DESKTOP_TEST_TOFU: 'reject' } }).mod.testTofuAnswer(), false)
})

test('a packaged test build (MUMBLE_NEO_DESKTOP_TEST_BUILD=1 at build time) honours the variable', () => {
  const { mod, hook } = load(testBuild, { packaged: true, env: ON })
  assert.equal(mod.TEST, true)
  assert.equal(mod.testTofuAnswer(), true)
  assert.ok(hook)
})

test('without the variable nothing is in test mode', () => {
  for (const code of [releaseBuild, testBuild]) {
    for (const packaged of [true, false]) {
      const { mod, hook } = load(code, { packaged, env: {} })
      assert.equal(mod.TEST, false)
      assert.equal(mod.testTofuAnswer(), null)
      assert.equal(hook, undefined)
    }
  }
})
