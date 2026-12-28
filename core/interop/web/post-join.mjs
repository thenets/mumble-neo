// A real browser and core/neo-client together, after the join: chat both ways,
// the roster, channel creation, moves, comments and the permission query.
// Run it with core/interop/web/post-join.sh (it builds the Rust peer).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { sessionOf } from '../../../web/integration/e2ee-checks.mjs'
import { Harness, parseArgs, RUN, sleep, within } from '../../../web/integration/harness.mjs'

const args = parseArgs()

function launchPeer(path, address, name, transport) {
  const child = spawn(path, [address, name, transport], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  let diagnostic = ''
  let code = null
  const completed = new Promise((resolve) => {
    child.once('error', (error) => {
      diagnostic += String(error)
      resolve({ error })
    })
    child.once('close', (exitCode, signal) => {
      code = exitCode ?? signal
      resolve({ code })
    })
  })
  child.stdin.on('error', () => undefined)
  child.stderr.on('data', (data) => {
    diagnostic += data.toString()
  })
  createInterface({ input: child.stdout }).on('line', (line) => lines.push(line))
  return {
    lines,
    send: (line) => child.stdin.write(`${line}\n`),
    /** The first line (from `from` on) that matches, waited for up to `ms`. */
    async wait(test, ms, from = 0) {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        const hit = lines.slice(from).find(test)
        if (hit) return hit
        if (code !== null) break
        await sleep(100)
      }
      throw new Error(`Rust peer timed out or exited (${code ?? 'running'}): ${diagnostic.trim()}; saw ${lines.slice(from).join(' | ')}`)
    },
    async close() {
      child.stdin.write('quit\n')
      child.stdin.end()
      const result = await within(completed, 4500, 'Rust peer exit').catch(async (error) => {
        child.kill('SIGKILL')
        await completed
        throw error
      })
      if (result.code !== 0) throw new Error(`Rust peer exited: ${diagnostic.trim() || result.code || result.error}`)
    },
  }
}

async function waitFor(read, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await sleep(150)
  }
  return null
}

async function exercise(h, webTransport, rustTransport) {
  console.log(`\n  browser on ${webTransport}, Rust on ${rustTransport}`)
  const tag = `${webTransport}-${RUN}`
  const web = await h.join({ name: `web-${tag}`, query: `?transport=${webTransport}` })
  if (!(await h.connected(web))) throw new Error('browser did not connect')
  const webSession = await sessionOf(web, web.name)
  const rustName = `rust-${tag}`
  const rust = launchPeer(process.env.NEO_POST_JOIN_PEER, new URL(h.url).host, rustName, rustTransport)
  try {
    const ready = await rust.wait((l) => l.startsWith('connected '), args.timeout)
    const rustSession = Number(ready.split(' ')[1])
    h.check('Rust joined', rustSession > 0 && rustSession !== webSession, `session ${rustSession}`)

    // The roster, both ways.
    const seen = await h.seesAll(web, [rustName])
    h.check('the browser lists the Rust user', seen.ok, seen.seen.replace(/\s+/g, ' '))

    // Chat: browser to Rust, Rust to browser. Both sit in the root channel.
    let mark = rust.lines.length
    const toRust = `hello rust ${tag}`
    await h.say(web, toRust)
    const got = await rust.wait((l) => l === `text ${webSession} ${toRust}`, 8000, mark).catch(() => null)
    h.check('Rust receives the browser chat message with the right sender', !!got, got ?? '')

    const toWeb = `hello browser ${tag}`
    rust.send(`text 0 ${toWeb}`)
    const shown = await waitFor(async () => (await web.page.locator('.conv-msg__text', { hasText: toWeb }).count()) > 0, 8000)
    h.check('the browser shows the Rust chat message', !!shown)
    const author = await web.page.locator('.conv-msg', { hasText: toWeb }).locator('.conv-msg__author').first().innerText().catch(() => '')
    h.check('the browser attributes it to the Rust user', author.includes(rustName), author)

    // A direct message, Rust to the browser.
    const direct = `psst ${tag}`
    rust.send(`dm ${webSession} ${direct}`)
    const directShown = await waitFor(async () => (await web.page.locator('.conv-msg__text', { hasText: direct }).count()) > 0, 8000)
    h.check('the browser receives a direct message from Rust', !!directShown)

    // A guest has no MakeChannel on the root (the default ACL, as in Go): refused.
    mark = rust.lines.length
    rust.send(`create 0 denied-${tag}`)
    const denied = await rust.wait((l) => /^result \d+ \d+ \d+$/.test(l), 8000, mark)
    h.check('a permanent channel is refused to a guest (PERMISSION_DENIED)', denied.split(' ')[2] === '1', denied)
    await sleep(300)
    h.check('the browser does not list the refused channel', (await web.page.locator('.channel-name', { hasText: `denied-${tag}` }).count()) === 0)

    // A temporary channel is allowed: the reply says so, the browser follows.
    mark = rust.lines.length
    const room = `room-${tag}`
    rust.send(`temp 0 ${room}`)
    const created = await rust.wait((l) => /^result \d+ \d+ \d+$/.test(l), 8000, mark)
    const [, , code, channel] = created.split(' ').map(Number)
    console.log(`   temporary channel create answered: ${created}`)
    if (code === 0) {
      const listed = await waitFor(async () => (await web.page.locator('.channel-name', { hasText: room }).count()) > 0, 8000)
      h.check('the browser lists the channel Rust created', !!listed)
      const echoed = await rust.wait((l) => l === `channel ${channel} 0 ${room}`, 5000, mark).catch(() => null)
      h.check('Rust sees its own channel in the state stream', !!echoed, echoed ?? '')

      // The creator of a temporary channel is moved into it; the browser sees
      // the user under it, and the chat of that channel does not reach the
      // browser in the root.
      const moved = await rust.wait((l) => l.startsWith(`user ${rustSession} ${channel} `), 8000, mark).catch(() => null)
      h.check('Rust is moved into its temporary channel and told so', !!moved, moved ?? rust.lines.slice(mark).join(' | '))
      const underRoom = await waitFor(
        async () =>
          web.page.evaluate(
            ({ channel, session }) => !!document.querySelector(`[data-channel-id="${channel}"] [data-session="${session}"]`),
            { channel, session: rustSession },
          ),
        8000,
      )
      h.check('the browser shows the Rust user under the new channel', !!underRoom)

      const quiet = `into the room ${tag}`
      rust.send(`text ${channel} ${quiet}`)
      await sleep(1200)
      h.check('a message to another channel does not reach the browser', (await web.page.locator('.conv-msg__text', { hasText: quiet }).count()) === 0)

      // Leaving the empty temporary channel deletes it, for everyone.
      mark = rust.lines.length
      rust.send('move 0')
      const back = await rust.wait((l) => l.startsWith(`user ${rustSession} 0 `), 8000, mark).catch(() => null)
      h.check('Rust moves back to the root', !!back, back ?? '')
      const removed = await rust.wait((l) => l === `removed ${channel}`, 8000, mark).catch(() => null)
      h.check('the empty temporary channel is removed (Rust told)', !!removed, removed ?? '')
      const unlisted = await waitFor(async () => (await web.page.locator('.channel-name', { hasText: room }).count()) === 0, 8000)
      h.check('the browser drops the removed temporary channel', !!unlisted)
    } else {
      h.check('Rust may create a temporary channel', false, created)
    }

    // A comment is a state change every peer, including the sender, gets.
    mark = rust.lines.length
    rust.send(`comment commented ${tag}`)
    const comment = await rust.wait((l) => l.startsWith(`user ${rustSession} `) && l.endsWith(`commented ${tag}`), 8000, mark).catch(() => null)
    h.check('a comment change comes back as a user state', !!comment, comment ?? '')

    // The permission query is answered, with the Cached bit set.
    mark = rust.lines.length
    rust.send('perm 0')
    const perm = await rust.wait((l) => l.startsWith('perm 0 '), 8000, mark).catch(() => null)
    h.check('the permission query is answered for the root channel', !!perm && Number(perm.split(' ')[2]) > 0, perm ?? '')

    // Plugin data from Rust to the browser must be accepted.
    mark = rust.lines.length
    rust.send(`plugin ${webSession} test.data ping`)
    const accepted = await rust.wait((l) => l.startsWith('sent '), 3000, mark).catch(() => null)
    h.check('plugin data is accepted for sending', !!accepted, accepted ?? '')
    await sleep(500)
  } finally {
    await rust.close()
  }
  // The browser notices the Rust user leaving.
  const gone = await waitFor(async () => !(await web.seenNames()).includes(rustName), 8000)
  h.check('the browser drops the Rust user when it leaves', !!gone)
  const errors = web.errors.filter((error) => !/favicon|net::ERR_|certificate/i.test(error))
  h.check('browser reports no application errors', errors.length === 0, errors.join('\n'))
  await web.close()
}

async function main() {
  if (!process.env.NEO_POST_JOIN_PEER) throw new Error('run this test through core/interop/web/post-join.sh')
  const h = new Harness(args)
  await h.requireServer()
  try {
    await exercise(h, 'quic', 'relay')
    await exercise(h, 'relay', 'quic')
    await h.finish('A browser and core/neo-client agreed on chat, channels, moves and state after the join.')
  } catch (error) {
    await h.cleanup()
    throw error
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
