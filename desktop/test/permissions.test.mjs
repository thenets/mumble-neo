/**
 * The page's permissions (src/permissions.ts), as main.ts's session handlers
 * answer them, with a device switch during a call in mind: every new
 * microphone is a 'media' request, the device lists need the 'media' check
 * (labels and ids), a chosen speaker needs 'speaker-selection'. Switching back
 * and forth many times must get the same answer every time, and only the
 * chosen server's origin may have them.
 *
 * src/permissions.ts is bundled with esbuild and run as a plain module: no
 * Electron, no server, no window.
 *
 * Usage: cd desktop && node --test test/   (make desktop-test runs it first)
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const r = await build({
  entryPoints: [path.join(desktop, 'src/permissions.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  logLevel: 'silent',
})
const module = { exports: {} }
new Function('require', 'module', 'exports', r.outputFiles[0].text)(
  (name) => {
    throw new Error(`unexpected require(${name})`)
  },
  module,
  module.exports,
)
const { allowPermission, GRANT } = module.exports

const chosen = 'https://voice.example.com:8443'
const page = `${chosen}/`

test('device switching needs media (getUserMedia, device labels) and speaker-selection (setSinkId)', () => {
  assert.ok(GRANT.has('media'))
  assert.ok(GRANT.has('speaker-selection'))
  // The request handler sees the page URL, the check handler the origin.
  for (const requesting of [page, chosen, `${chosen}/settings?x=1`]) {
    assert.equal(allowPermission('media', requesting, chosen), true, requesting)
    assert.equal(allowPermission('speaker-selection', requesting, chosen), true, requesting)
  }
})

test('switching back and forth many times gets the same answer every time', () => {
  // A switch: the device list (check), the new microphone (request), the speaker (check).
  const asks = ['media', 'media', 'speaker-selection']
  for (let i = 0; i < 500; i++) {
    for (const p of asks) assert.equal(allowPermission(p, i % 2 ? page : chosen, chosen), true, `${p} at switch ${i}`)
  }
})

test('only the chosen server: not another origin, not the picker, not before a server is chosen', () => {
  for (const p of ['media', 'speaker-selection']) {
    assert.equal(allowPermission(p, 'https://voice.example.com:8444/', chosen), false, 'another port')
    assert.equal(allowPermission(p, 'http://voice.example.com:8443/', chosen), false, 'plain http')
    assert.equal(allowPermission(p, 'https://other.example.com:8443/', chosen), false, 'another host')
    assert.equal(allowPermission(p, 'file:///app/out/static/picker.html', chosen), false, 'the picker page')
    assert.equal(allowPermission(p, '', chosen), false, 'no origin')
    assert.equal(allowPermission(p, 'not a url', chosen), false, 'garbage')
    assert.equal(allowPermission(p, page, null), false, 'no server chosen (the picker shows)')
  }
})

test('nothing outside the list, even for the chosen server', () => {
  for (const p of ['midi', 'midiSysex', 'geolocation', 'hid', 'serial', 'usb', 'bluetooth', 'pointerLock', 'openExternal', 'unknown']) {
    assert.equal(allowPermission(p, page, chosen), false, p)
  }
})
