// Host-side tests of RemoteTcp's control connection (web/integration/native-e2e.mjs),
// against a fake app (TestModeIO's protocol), no VM: `node --test windows/test/*.test.mjs`.
//
// Once in windows-e2e the control TCP connection between the host
// and the VM died silently, both ways, while the app went on (its stdout
// kept saying stats lines): every later command got "no answer". The driver
// now notices (keepalive, a "health" ping when the line goes quiet),
// reconnects, skips the history the app replays to a new client, and sends
// again what it wrote into the dead connection.

import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'

import { RemoteTcp, NativeApp } from '../../web/integration/native-e2e.mjs'

/**
 * A fake app's control port, as TestModeIO: every client first gets the
 * history, then the live lines; "health" is answered to the asker only;
 * "echo <x>" says "neotest echo text=<x>" to everyone; "record-tail <s>"
 * answers the asker. blackhole() makes the current connections dead both
 * ways without closing them (what the VM's network did).
 */
function fakeApp() {
  const history = []
  const clients = new Set()
  const dead = new WeakSet()
  const commands = []
  const write = (c, line) => {
    if (!dead.has(c)) c.write(`${line}\n`)
  }
  const say = (line) => {
    history.push(line)
    for (const c of clients) write(c, line)
  }
  let deadOnArrival = 0
  const server = net.createServer((c) => {
    clients.add(c)
    if (deadOnArrival > 0) {
      deadOnArrival--
      dead.add(c)
    }
    for (const l of history) write(c, l)
    let buf = ''
    c.on('data', (d) => {
      if (dead.has(c)) return
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        commands.push(line)
        const [word, ...rest] = line.split(' ')
        if (word === 'health') write(c, 'neotest health ui_ms=0 running=- pending=0')
        else if (word === 'echo') say(`neotest echo text=${rest.join('_')}`)
        // A while to answer (a real one is a large line): a link that dies meanwhile swallows it.
        else if (word === 'record-tail') setTimeout(() => write(c, 'neotest record-tail rate=8000 data=AAAAAA=='), 200)
        else if (word === 'quit') {
          say('neotest quit')
          server.close()
          for (const x of clients) x.end()
        }
      }
    })
    c.on('error', () => undefined)
    c.on('close', () => clients.delete(c))
  })
  return {
    server,
    commands,
    say,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    blackhole: (next = 0) => {
      for (const c of clients) dead.add(c)
      deadOnArrival = next
    },
    reset: () => {
      for (const c of clients) c.resetAndDestroy()
    },
    close: () => {
      for (const c of clients) c.destroy()
      server.close()
    },
  }
}

/** RemoteTcp on the fake app: no VM, the app "launched" already. */
class FakeVmTransport extends RemoteTcp {
  constructor(port, { exitCode = null } = {}) {
    super({ ip: '127.0.0.1', runDir: '/tmp', ps: async () => (exitCode === null ? 'running' : `exit=${exitCode}`) })
    this.port = port
  }

  start(_env, { onLine, onExit, onStderr }) {
    this.onExit = onExit
    this.onStderr = onStderr
    this.started = this.connect(onLine)
  }
}

const quick = { idleMs: 200, pingMs: 400 }

async function launch(fake, o = {}) {
  const port = await fake.listen()
  const via = new FakeVmTransport(port, o)
  Object.assign(via, quick)
  const app = new NativeApp({ name: 'w', address: '127.0.0.1:1', label: 'fake', shots: '/tmp' }, via)
  return { app, via }
}

test('a control connection that dies silently is noticed, reconnected, and the command goes through', async (t) => {
  const fake = fakeApp()
  t.after(() => fake.close())
  fake.say('neotest started pid=1')
  const { app, via } = await launch(fake)
  t.after(() => via.stopWatch?.())
  assert.ok(await app.waitFor('started', () => true, 3000))
  app.send('echo one')
  assert.ok(await app.waitFor('echo', (e) => e.text === 'one', 3000))

  fake.blackhole()
  // Said while the connection is dead: the replay brings it.
  fake.say('neotest stats sent=10')
  const mark = app.lines.length
  app.send('echo two')
  const two = await app.waitFor('echo', (e) => e.text === 'two', 8000, mark)
  assert.ok(two, 'no answer after the connection died: the driver did not reconnect')
  // The replayed history did not come twice.
  assert.equal(app.lines.filter((e) => e.word === 'started').length, 1)
  assert.equal(app.lines.filter((e) => e.word === 'echo' && e.text === 'one').length, 1)
  assert.equal(app.lines.filter((e) => e.word === 'stats').length, 1)
  assert.ok(via.reconnects >= 1)
  assert.equal(app.exit, null)
})

test('a pending record-tail is asked again on the new connection', async (t) => {
  const fake = fakeApp()
  t.after(() => fake.close())
  fake.say('neotest started pid=1')
  const { app, via } = await launch(fake)
  t.after(() => via.stopWatch?.())
  await app.waitFor('started', () => true, 3000)
  fake.blackhole()
  const tail = await via.tail(null, 1)
  assert.equal(tail.error, undefined, `record-tail failed: ${tail.error}`)
  assert.equal(tail.rate, 8000)
})

test('a new connection that dies too before answering: the command and the record-tail are asked a third time', async (t) => {
  const fake = fakeApp()
  t.after(() => fake.close())
  fake.say('neotest started pid=1')
  const { app, via } = await launch(fake)
  t.after(() => via.stopWatch?.())
  await app.waitFor('started', () => true, 3000)
  const tailSoon = via.tail(null, 1)
  // An answer to something else comes after the record-tail was written, then the link dies (and the next one on arrival).
  await new Promise((r) => setTimeout(r, 50))
  fake.say('neotest stats sent=1')
  await new Promise((r) => setTimeout(r, 50))
  fake.blackhole(1)
  const mark = app.lines.length
  app.send('echo four')
  assert.ok(await app.waitFor('echo', (e) => e.text === 'four', 10000, mark), 'echo four never answered')
  const tail = await tailSoon
  assert.equal(tail.error, undefined, `record-tail failed: ${tail.error}`)
  assert.ok(via.reconnects >= 2, `reconnects ${via.reconnects}`)
  assert.equal(app.lines.filter((e) => e.word === 'started').length, 1)
})

test('a connection reset while the app runs reconnects instead of reporting an exit', async (t) => {
  const fake = fakeApp()
  t.after(() => fake.close())
  fake.say('neotest started pid=1')
  const { app, via } = await launch(fake)
  t.after(() => via.stopWatch?.())
  await app.waitFor('started', () => true, 3000)
  fake.reset()
  await new Promise((r) => setTimeout(r, 300))
  const mark = app.lines.length
  app.send('echo three')
  assert.ok(await app.waitFor('echo', (e) => e.text === 'three', 8000, mark))
  assert.equal(app.exit, null)
})

test('record-tail answers decode as float32 (older apps) and as s16', () => {
  const f = Buffer.alloc(8)
  f.writeFloatLE(0.5, 0)
  f.writeFloatLE(-0.25, 4)
  const a = RemoteTcp.parseTail(`neotest record-tail rate=48000 data=${f.toString('base64')}`)
  assert.deepEqual([a.rate, ...a.samples], [48000, 0.5, -0.25])
  const s = Buffer.alloc(4)
  s.writeInt16LE(16384, 0)
  s.writeInt16LE(-32768, 2)
  const b = RemoteTcp.parseTail(`neotest record-tail rate=48000 format=s16 data=${s.toString('base64')}`)
  assert.deepEqual([...b.samples], [0.5, -1])
  assert.equal(RemoteTcp.parseTail('neotest record-tail error=no_recording').error, 'no recording')
})

test('an app that quits is still an exit, at once', async (t) => {
  const fake = fakeApp()
  t.after(() => fake.close())
  fake.say('neotest started pid=1')
  const { app, via } = await launch(fake, { exitCode: 0 })
  t.after(() => via.stopWatch?.())
  await app.waitFor('started', () => true, 3000)
  const t0 = Date.now()
  const r = await app.quit(5000)
  assert.equal(r.code, 0)
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`)
})
