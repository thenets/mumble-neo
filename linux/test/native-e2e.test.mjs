// Host-side tests of the native e2e driver's Linux parts
// (web/integration/native-e2e.mjs), no VM and no app:
// `node --test linux/test/*.test.mjs` (part of `make dotnet-test`).
//
// The platform branches of the shared steps became capability flags
// (PLATFORM_CAPS) when Linux joined; these pin that Windows and the Mac keep
// exactly the checks they had, and that the VM paths a step builds for a
// screenshot stay each platform's own (C:\…\shots\… on Windows, /home/…/shots/…
// on Linux).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LinuxVm, PLATFORM_CAPS, RemoteTcp } from '../../web/integration/native-e2e.mjs'

test('Windows keeps every extra check it had before the flags (no camera step yet); the Mac only the camera step', () => {
  assert.deepEqual(PLATFORM_CAPS.windows, {
    drawnMenus: true, liveInfo: true, whisperShots: true, volumeShot: true, desktopChat: true, keyPaths: true, camera: false,
  })
  assert.deepEqual(PLATFORM_CAPS.macos, { camera: true })
})

test('Linux takes the drawn menus, info, shots, desktop chat and the camera step, not the global key paths yet', () => {
  const c = PLATFORM_CAPS.linux
  assert.equal(c.drawnMenus && c.liveInfo && c.whisperShots && c.volumeShot && c.desktopChat && c.camera, true)
  assert.equal(c.keyPaths, false)
})

test('each transport builds its own VM paths', () => {
  const win = new RemoteTcp({ runDir: 'C:\\neo\\e2e\\run' })
  win.recordPath('quic')
  assert.equal(win.remotePath('x.png'), 'C:\\neo\\e2e\\run\\shots\\x.png')
  assert.ok(win.port >= RemoteTcp.PORTS[0] && win.port <= RemoteTcp.PORTS[1])

  const lin = new LinuxVm({ runDir: '/home/neo/neo/e2e/run', lane: 'e2e' })
  const wav = lin.recordPath('quic')
  assert.match(wav, /^\/home\/neo\/neo\/e2e\/run\/quic-.+\.wav$/)
  assert.equal(lin.remotePath('x.png'), '/home/neo/neo/e2e/run/shots/x.png')
  assert.ok(lin.port >= LinuxVm.PORTS[0] && lin.port <= LinuxVm.PORTS[1], `port ${lin.port}`)
  assert.match(lin.unit, /^neo-e2e-e2e-quic-[A-Za-z0-9._@-]+$/)
})
