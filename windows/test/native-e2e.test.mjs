// Host-side tests of the native e2e driver (web/integration/native-e2e.mjs),
// no VM and no app: `node --test windows/test/*.test.mjs` (part of `make dotnet-test`).
//
// The flake they pin: in a full gate, windows-e2e's step 1 failed "the app
// asks about the self-signed certificate (TOFU) — no question" and then
// passed "the app connects after trusting it". The app's TCP replay of every
// line said so far was not at fault; the driver's wait was: waitFor's window
// started when the suite *asked*, right after launch, while launching in the
// VM (ssh, run-interactive's scheduled task, a cold .NET/WinUI start, the
// control port's connect retries) took more than the 30 s of the TOFU wait
// under load — but less than that plus the 45 s of the connect wait. A
// window now counts from the app's first line (with a separate cap on the
// launch itself).

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { NativeApp, diagnose } from '../../web/integration/native-e2e.mjs'

/** A transport whose app says `lines` after `delay` ms (a slow launch), or never. */
function slowTransport({ delay, lines = [] }) {
  return {
    recordPath: () => '/nonexistent.wav',
    start(_env, { onLine, onExit }) {
      this.onExit = onExit
      if (delay === null) return
      setTimeout(() => {
        for (const l of lines) onLine(l)
      }, delay)
    },
    write() {},
    kill() {},
  }
}

const app = (via, o = {}) => new NativeApp({ name: 'w', address: '127.0.0.1:1', label: 't', shots: '/tmp', ...o }, via)

test('a wait does not run out while the app is still launching (the TOFU flake)', async () => {
  // The question comes 300 ms after launch; the wait is 150 ms; it must
  // still see it, because the app said nothing before then.
  const a = app(slowTransport({ delay: 300, lines: ['neotest started pid=1', 'neotest untrusted fingerprint=ab changed=0'] }))
  const ev = await a.waitFor('untrusted', () => true, 150)
  assert.ok(ev, 'the untrusted line was missed: the wait ran out before the app had started')
  assert.equal(ev.changed, '0')
})

test('once the app is up, a wait still times out on time', async () => {
  const a = app(slowTransport({ delay: 0, lines: ['neotest started pid=1'] }))
  await a.waitFor('started', () => true, 1000)
  const t0 = Date.now()
  const ev = await a.waitFor('untrusted', () => true, 150)
  assert.equal(ev, null)
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`)
})

test('an app that never starts: the wait gives up at the launch cap', async () => {
  const a = app(slowTransport({ delay: null }), { launchMs: 200 })
  const t0 = Date.now()
  assert.equal(await a.waitFor('untrusted', () => true, 50), null)
  assert.ok(Date.now() - t0 >= 200 - 20, `gave up after ${Date.now() - t0} ms`)
})

test('an app that exits before saying anything: the wait times out after it', async () => {
  const via = slowTransport({ delay: null })
  const a = app(via, { launchMs: 60000 })
  setTimeout(() => via.onExit({ code: 1, signal: null }), 50)
  const t0 = Date.now()
  assert.equal(await a.waitFor('untrusted', () => true, 100), null)
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`)
})

test('a line already seen resolves at once; a later match resolves its waiter once', async () => {
  const a = app(slowTransport({ delay: 0, lines: ['neotest started pid=1', 'neotest self registered=0'] }))
  await a.waitFor('started', () => true, 1000)
  assert.equal((await a.waitFor('self', () => true, 10)).registered, '0')
  const later = a.next('self', (e) => e.registered === '1', 1000)
  a.onLine('neotest self registered=1')
  assert.equal((await later).registered, '1')
})

// once in windows-e2e the app stopped answering after "listen Root"
// and the app's log was gone by the time anyone looked. A step with failed
// checks now leaves its own diagnostics.
test('a failed step leaves diagnostics: health, the lines received, the transport\'s files', async () => {
  const via = {
    ...slowTransport({ delay: 0, lines: ['neotest started pid=1', 'neotest stall ui_ms=2250 running=volume running_ms=2250 pending=3'] }),
    write(line) {
      if (line === 'health') setTimeout(() => a.onLine('neotest health ui_ms=7000 running=volume running_ms=7000 pending=3 stalls=1'), 10)
    },
    async collect(app, dir) {
      writeFileSync(join(dir, `${app.label}-stdout.txt`), 'neotest started pid=1\n')
      return [`${app.label}-stdout.txt`]
    },
  }
  const a = app(via)
  await a.waitFor('started', () => true, 1000)
  const shots = mkdtempSync(join(tmpdir(), 'neo-diag-'))
  const logged = []
  const log = console.log
  console.log = (...args) => logged.push(args.join(' '))
  try {
    await diagnose({ shots }, [a], 'stepWhisper')
  } finally {
    console.log = log
  }
  const dir = join(shots, 'diag', 'stepWhisper')
  assert.ok(logged.some((l) => l.includes('neotest health ui_ms=7000')), logged.join('\n'))
  assert.match(readFileSync(join(dir, 't-received.txt'), 'utf8'), /Z neotest stall ui_ms=2250/)
  assert.ok(existsSync(join(dir, 't-stdout.txt')))
})

test('an app that does not answer health is reported as such, not waited on forever', async () => {
  const a = app(slowTransport({ delay: 0, lines: ['neotest started pid=1'] }))
  await a.waitFor('started', () => true, 1000)
  const t0 = Date.now()
  assert.equal(await a.health(100), null)
  assert.ok(Date.now() - t0 < 1000)
})
