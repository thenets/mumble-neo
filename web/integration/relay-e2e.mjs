/**
 * The WebSocket relay fallback, end to end: real browsers, a real server, and
 * (scenarios 4 and 5) a real reverse proxy, Caddy in docker.
 *
 * When UDP cannot reach the server, the client carries the same session over
 * one WebSocket on the page's TCP origin (docs/protocol.md §10). How the
 * browsers are kept off UDP: a Playwright route rewrites the
 * webtransport.url of /api/v1/info, exactly the realistic situation (the page
 * and info come over TCP; the advertised QUIC address does not answer).
 * ?transport= is never used here.
 *
 *   1. UDP blocked, fast fail (info names a closed UDP port): both join over
 *      the relay, voice both ways, chat, the UI says relay; the QUIC-only
 *      error text never appears in the page, at any time.
 *   2. UDP black hole (a socket that reads and discards): the relay is used
 *      within ~5 s of pressing Join; voice both ways.
 *   3. Mixed path: one browser on QUIC, one on the relay, same channel,
 *      voice both ways.
 *   4. Through Caddy (TCP only, self-signed upstream, default config): the
 *      page loads through Caddy, info still names an unreachable QUIC
 *      address; join, voice, chat, an avatar crosses; with -trusted-proxies
 *      the server records the browser's address (the one Caddy saw), not
 *      Caddy's.
 *   5. Recovery: Caddy restarts mid-call; both reconnect over the relay
 *      without a reload and voice resumes. Then info is no longer rewritten
 *      (it names the server's real, reachable QUIC address) and Caddy
 *      restarts again: the reconnect lands on QUIC.
 *   6. Both paths down (the server is killed; info still answers): the
 *      combined retriable error is shown, never the QUIC-only one; the server
 *      comes back and both recover by themselves, voice resumes.
 *
 * 6 runs before 4 and 5: a docker container coming or going changes the
 * host's network under Chromium, and a page loading at that moment fails.
 *
 * Needs run.sh's server control (E2E_SERVER_CTL). Scenarios 4 and 5 need
 * docker and the caddy:2 image (pulled if missing); without them they SKIP.
 *
 * Usage: E2E_TARGET=relay-e2e.mjs web/integration/run.sh   (make e2e-relay)
 */
import { execFileSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join as pathJoin } from 'node:path'
import { deflateSync } from 'node:zlib'

import { Harness, fillJoin, parseArgs, RUN, serverCtl, sleep } from './harness.mjs'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from './e2ee-checks.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

const QUIC_ONLY = 'Could not open the QUIC connection'
const BOTH_FAILED = 'Could not reach the server over QUIC or the relay.'
/** Connection noise these scenarios cause on purpose. */
const EXPECTED_ERRORS = /WebTransport|QUIC|WebSocket|connection|closed|session|stream|reset|timed out|abort|502|Failed to load resource/i

/**
 * Records the first time QUIC_ONLY shows up anywhere in the document (text
 * or attributes such as a tooltip), so a message shown for a moment counts.
 */
const watchScript = (text) => {
  window.__relayE2E = { quicError: null }
  const check = () => {
    if (window.__relayE2E.quicError) return
    const html = document.documentElement?.outerHTML ?? ''
    const i = html.indexOf(text)
    if (i >= 0) window.__relayE2E.quicError = html.slice(Math.max(0, i - 80), i + 120)
  }
  new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
}

/** A port free for TCP and UDP right now (nothing will listen on it). */
async function freePort() {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const s = createServer()
      s.once('error', reject)
      s.listen(0, '0.0.0.0', () => {
        const p = s.address().port
        s.close(() => resolve(p))
      })
    })
    if ([4096, 5173, 5174, 8443].includes(port)) continue
    const udpFree = await new Promise((resolve) => {
      const u = createSocket('udp4')
      u.once('error', () => resolve(false))
      u.bind(port, '0.0.0.0', () => u.close(() => resolve(true)))
    })
    if (udpFree) return port
  }
}

/** A UDP socket that reads everything and answers nothing. */
async function blackHole() {
  const port = await freePort()
  const sock = createSocket('udp4')
  let packets = 0
  sock.on('message', () => packets++)
  await new Promise((resolve) => sock.bind(port, '0.0.0.0', resolve))
  return { port, packets: () => packets, close: () => sock.close() }
}

/**
 * What a peer's /api/v1/info says about QUIC: route.quic() returns the
 * webtransport.url to advertise, or null for the server's own answer. With
 * cacheWhenDown, a failed fetch is answered with the last good info, so the
 * TCP origin "answers" while both transports are down (scenario 6).
 */
function infoRoute(route) {
  return async (page) => {
    await page.context().route('**/api/v1/info', async (r) => {
      let res = null
      let info = null
      try {
        res = await r.fetch({ timeout: 5000 })
        if (res.ok()) info = await res.json()
      } catch {
        res = null
      }
      if (info) route.last = info
      else if (route.cacheWhenDown && route.last) info = structuredClone(route.last)
      if (!info) return res ? r.fulfill({ response: res }) : r.abort('connectionrefused')
      const quic = route.quic()
      if (quic) info.webtransport.url = quic
      route.fetches = (route.fetches ?? 0) + 1
      await r.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(info) })
    })
  }
}

/** A solid-colour PNG (the avatar fixture). */
function png(size, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())])
  const raw = Buffer.concat(Array.from({ length: size }, () => row))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

function docker(...argv) {
  return execFileSync('docker', argv, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 }).toString().trim()
}

/** Why docker + caddy:2 cannot be used here, or '' when they can. */
function dockerProblem() {
  try {
    docker('version', '--format', '{{.Server.Version}}')
  } catch (err) {
    return `docker is not usable (${String(err.stderr ?? err.message).trim().split('\n')[0]})`
  }
  try {
    docker('image', 'inspect', 'caddy:2')
  } catch {
    try {
      docker('pull', 'caddy:2')
    } catch (err) {
      return `the caddy:2 image cannot be pulled (${String(err.stderr ?? err.message).trim().split('\n')[0]})`
    }
  }
  return ''
}

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: relay-e2e needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const serverUrl = new URL(h.url)
  const HOST = serverUrl.hostname
  const SPORT = Number(serverUrl.port)
  console.log(`relay fallback test against ${h.url}`)
  // RELAY_SCENARIOS=1,3 runs only those (4 and 5 go together); default all.
  const only = process.env.RELAY_SCENARIOS?.split(',').map((v) => v.trim())
  const want = (n) => !only || only.includes(String(n))

  let serverArgs = []
  let caddy = null
  const removeCaddy = () => {
    if (caddy) {
      try {
        docker('rm', '-f', caddy.name)
      } catch {
        /* already gone */
      }
      caddy = null
    }
  }
  process.on('exit', removeCaddy)

  // Each scenario's people have their own names: a QUIC session whose
  // browser was closed is only dropped at the idle timeout.
  let scenario = 0
  /** A peer through the real join form, with its own info route and the QUIC-text watch. */
  const open = async (name, voice, route, url = h.url) => {
    const saved = h.url
    h.url = url
    try {
      return await h.open({
        name: `${name}${scenario}${RUN}`,
        voice,
        beforeGoto: async (page) => {
          await page.addInitScript(watchScript, QUIC_ONLY)
          if (route) await infoRoute(route)(page)
        },
      })
    } finally {
      h.url = saved
    }
  }
  /** Press Join; resolves with the ms until the debug hook says connected (null: never). */
  const joinTimed = async (peer, within = args.timeout) => {
    await fillJoin(peer.page, { name: peer.name })
    const t0 = Date.now()
    await peer.page.click('button[type=submit]')
    const ok = await h.connected(peer, within)
    const ms = ok ? Date.now() - t0 : null
    if (!ok) peer.joinError = ((await peer.page.locator('.join-error').first().textContent({ timeout: 1000 }).catch(() => '')) ?? '').trim() || `phase=${(await peer.hook().catch(() => null))?.phase}`
    if (ok) await peer.page.waitForSelector('.workspace', { timeout: args.timeout }).catch(() => undefined)
    return ms
  }
  const join = async (name, voice, route, url) => {
    const peer = await open(name, voice, route, url)
    const ms = await joinTimed(peer)
    const t = await transport(peer)
    h.check(`${peer.name} joins`, ms !== null, ms !== null ? `${ms} ms, over ${t}` : `never connected: ${peer.joinError}`)
    return { peer, ms }
  }
  const close = async (...peers) => {
    for (const p of peers) {
      await p.page.click('[aria-label="Disconnect"]', { timeout: 2000 }).catch(() => undefined)
      await p.close().catch(() => undefined)
      h.peers.splice(h.peers.indexOf(p), 1)
    }
  }
  /** The path, once the debug hook's stats describe the live session (they lag the phase by up to a second). */
  const transport = async (peer) => {
    await peer.page.waitForFunction(() => window.__mumbleNeo?.phase === 'connected' && window.__mumbleNeo?.stats?.connected, null, { timeout: 5000 }).catch(() => undefined)
    return (await peer.stats().catch(() => null))?.transport ?? null
  }
  const quicErrorSeen = async (peer) => peer.page.evaluate(() => window.__relayE2E?.quicError ?? null).catch(() => null)
  const noQuicError = async (...peers) => {
    for (const p of peers) {
      const seen = await quicErrorSeen(p)
      h.check(`${p.name} never showed "${QUIC_ONLY}…"`, seen === null, seen ? JSON.stringify(seen) : '')
    }
  }
  /** The status line under your name and its tooltip. */
  const statusLine = async (peer) => {
    const el = peer.page.locator('.conv-conn').first()
    await peer.page
      .waitForFunction(() => /^Connected · (Relay|.*\d+ ms)/.test(document.querySelector('.conv-conn')?.textContent?.trim() ?? ''), null, { timeout: 10000 })
      .catch(() => undefined)
    return { text: ((await el.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim(), title: (await el.getAttribute('title').catch(() => '')) ?? '' }
  }
  /** Settings → Connection → Transport, then back to the conversation. */
  const settingsTransport = async (peer) => {
    const page = peer.page
    await page.click('[aria-label="Settings"]')
    await page.waitForSelector('.set-layout', { timeout: 10000 })
    await page.locator('.set-nav', { hasText: 'Connection' }).click()
    await sleep(400)
    const v = (await page.locator('#section-connection .set-row', { hasText: 'Transport' }).locator('.set-value').innerText().catch(() => '')).trim()
    await page.click('[aria-label="Back to conversation"]').catch(() => undefined)
    await page.waitForSelector('.composer-input', { timeout: 10000 }).catch(() => undefined)
    return v
  }
  const checkUi = async (peer, path) => {
    const s = await statusLine(peer)
    if (path === 'relay') {
      h.check(`${peer.name}'s status line says relay`, /^Connected · Relay \(TCP\)/.test(s.text), JSON.stringify(s.text))
      h.check(`${peer.name}'s status tooltip starts "Relay (TCP)"`, s.title.startsWith('Relay (TCP)'), JSON.stringify(s.title.slice(0, 60)))
    } else {
      h.check(`${peer.name}'s status line is plain (QUIC)`, /^Connected · QUIC · \d+ ms/.test(s.text), JSON.stringify(s.text))
      h.check(`${peer.name}'s status tooltip starts "QUIC"`, s.title.startsWith('QUIC'), JSON.stringify(s.title.slice(0, 60)))
    }
  }
  const hearBoth = async (a, b, label = '') => {
    for (const [l, s] of [
      [a, b],
      [b, a],
    ]) {
      const r = await h.hearPeer(l, s, args.settle)
      h.check(
        `${l.name} hears ${s.name}${label}`,
        r.heard,
        `${r.peakHz} Hz in session ${r.session}, ${r.ratio.toFixed(1)}x the other tones, rms ${r.rms.toFixed(3)}`,
      )
    }
  }
  const chat = async (from, to, text) => {
    await h.say(from, text)
    const got = await to.page
      .waitForFunction((m) => document.body.innerText.includes(m), text, { timeout: args.timeout })
      .then(() => true)
      .catch(() => false)
    h.check(`a chat message from ${from.name} reaches ${to.name}`, got)
  }
  const isTransport = async (peer, want) => {
    const t = await transport(peer)
    h.check(`${peer.name} is on ${want}`, t === want, `transport=${t}`)
  }

  // --- 1 -------------------------------------------------------------------
  console.log('\n  1. UDP blocked, fast fail: info names a closed UDP port')
  if (want(1)) {
    scenario = 1
    const closed = await freePort()
    const route = { quic: () => `https://${HOST}:${closed}/neo/v1` }
    const { peer: alice } = await join('alice', 'alice', route)
    const { peer: bob } = await join('bob', 'bob', route)
    for (const p of [alice, bob]) await isTransport(p, 'relay')
    for (const [p, o] of [
      [alice, bob],
      [bob, alice],
    ]) {
      const r = await h.seesAll(p, [o.name])
      h.check(`${p.name} sees ${o.name}`, r.ok)
    }
    await hearBoth(alice, bob)
    await chat(alice, bob, `over the relay ${RUN}`)
    for (const p of [alice, bob]) await checkUi(p, 'relay')
    // The diagnostics bar names the relay (it once said "webtransport" on any
    // path) and why QUIC was not used: the error names the advertised URL.
    {
      const why = (await alice.stats().catch(() => null))?.fallbackReason ?? ''
      h.check(`${alice.name}'s stats say why not QUIC, naming the advertised URL`, why.includes(`${HOST}:${closed}`), JSON.stringify(why))
      await alice.page.click('[data-diagnostics-toggle]')
      const diag = ((await alice.page.locator('#conv-diagnostics').textContent({ timeout: 5000 }).catch(() => '')) ?? '').replace(/\s+/g, ' ')
      h.check(
        `${alice.name}'s diagnostics bar reads "relay (TCP)", not "webtransport", and says why`,
        /^relay \(TCP\) · connected/.test(diag) && !/^webtransport/i.test(diag) && diag.includes(`why not QUIC: QUIC to https://${HOST}:${closed}/neo/v1 failed`),
        JSON.stringify(diag.slice(0, 160)),
      )
      await alice.page.click('[data-diagnostics-toggle]')
    }
    const st = await settingsTransport(bob)
    h.check(`${bob.name}'s Settings › Connection › Transport reads "Relay (TCP)"`, st === 'Relay (TCP)', JSON.stringify(st))
    for (const p of [alice, bob]) {
      const s = await p.stats()
      h.check(`${p.name} moves voice datagrams over the relay`, s?.datagramsSent > 0 && s?.datagramsRecv > 0, `sent=${s?.datagramsSent} recv=${s?.datagramsRecv} fallbackStream=${s?.fallbackStream}`)
    }
    await noQuicError(alice, bob)
    await close(alice, bob)
  }

  // --- 2 -------------------------------------------------------------------
  console.log('\n  2. UDP black hole: QUIC packets are read and dropped')
  if (want(2)) {
    scenario = 2
    const hole = await blackHole()
    const route = { quic: () => `https://${HOST}:${hole.port}/neo/v1` }
    const { peer: alice, ms: ta } = await join('alice', 'alice', route)
    const { peer: bob, ms: tb } = await join('bob', 'bob', route)
    for (const [p, ms] of [
      [alice, ta],
      [bob, tb],
    ]) {
      await isTransport(p, 'relay')
      h.check(`${p.name} is on the relay within 5 s of pressing Join`, ms !== null && ms <= 5000, `${ms} ms`)
    }
    h.check('QUIC really went into the black hole', hole.packets() > 0, `${hole.packets()} UDP packets swallowed`)
    await hearBoth(alice, bob)
    await noQuicError(alice, bob)
    await close(alice, bob)
    hole.close()
  }

  // --- 3 -------------------------------------------------------------------
  console.log('\n  3. Mixed path: one on QUIC, one on the relay, same channel')
  if (want(3)) {
    scenario = 3
    const closed = await freePort()
    const { peer: alice } = await join('alice', 'alice', { quic: () => null })
    const { peer: bob } = await join('bob', 'bob', { quic: () => `https://${HOST}:${closed}/neo/v1` })
    await isTransport(alice, 'quic')
    await isTransport(bob, 'relay')
    const r = await h.seesAll(alice, [bob.name])
    h.check(`${alice.name} sees ${bob.name}`, r.ok)
    await hearBoth(alice, bob)
    // End-to-end encrypted on the relay too: the WebSocket (and any proxy
    // terminating TLS in front of it) carries the same ciphertext.
    const be = await e2eeStats(bob)
    h.check(`${bob.name} (relay) opened ${alice.name}'s frames, none failed authentication`, be && be.framesOpened > 0 && be.authFailed === 0, be ? `opened ${be.framesOpened}` : 'no stats')
    await checkServerSawCiphertext(h, alice, bob, await sessionOf(alice, bob.name), { label: 'voice over the relay' })
    await checkUi(alice, 'quic')
    await checkUi(bob, 'relay')
    const st = await settingsTransport(alice)
    h.check(`${alice.name}'s Settings › Connection › Transport reads "QUIC"`, st === 'QUIC', JSON.stringify(st))
    await close(alice, bob)
  }

  // --- 6 (run before the docker scenarios: a container coming or going
  // changes the host's network under Chromium, which aborts a join) -------------------------------------------------------------------
  console.log('\n  6. Both paths down: the server is killed, info still answers')
  if (want(6)) {
    scenario = 6
    const closed = await freePort()
    const route = { quic: () => `https://${HOST}:${closed}/neo/v1`, cacheWhenDown: true }
    const { peer: alice } = await join('alice', 'alice', route)
    const { peer: bob } = await join('bob', 'bob', route)
    for (const p of [alice, bob]) await p.page.evaluate(() => (window.__neoMarker = 'still here'))
    ctl('kill')
    for (const p of [alice, bob]) {
      const banner = await p.page
        .waitForFunction((t) => document.querySelector('.connection-banner')?.textContent?.includes(t), BOTH_FAILED, { timeout: 60000 })
        .then(() => p.page.innerText('.connection-banner'))
        .catch(() => p.page.innerText('.connection-banner').catch(() => '(no banner)'))
      h.check(`${p.name} shows the combined error`, banner.includes(BOTH_FAILED), JSON.stringify(banner.replace(/\s+/g, ' ').slice(0, 120)))
      const hook = await p.hook()
      h.check(`${p.name} keeps retrying (the error is retriable)`, hook?.phase === 'reconnecting' || hook?.phase === 'connecting', `phase=${hook?.phase}`)
    }
    await noQuicError(alice, bob)
    const t0 = Date.now()
    ctl('start', ...serverArgs)
    const backAt = await Promise.all([alice, bob].map((p) => h.connected(p, 90000).then((ok) => (ok ? Date.now() - t0 : null))))
    for (const [i, p] of [alice, bob].entries()) {
      const back = backAt[i] !== null
      h.check(`${p.name} recovers by itself`, back, back ? `${(backAt[i] / 1000).toFixed(1)} s after the server came back (the retry backoff)` : '')
      await isTransport(p, 'relay')
      h.check(`${p.name}'s page was not reloaded`, (await p.page.evaluate(() => window.__neoMarker).catch(() => null)) === 'still here')
    }
    await hearBoth(alice, bob, ' again')
    await noQuicError(alice, bob)
    await close(alice, bob)
  }

  // --- 4 and 5 -------------------------------------------------------------
  const why = want(4) || want(5) ? dockerProblem() : 'not selected (RELAY_SCENARIOS)'
  if (why) {
    console.log(`\n  4. Through Caddy\n   SKIP ${why}`)
    console.log(`\n  5. Recovery through Caddy\n   SKIP ${why}`)
  } else {
    console.log('\n  4. Through a real proxy: Caddy in docker, TCP only')
    scenario = 4
    const CPORT = await freePort()
    const caddyUrl = `https://${HOST}:${CPORT}/`
    const caddyfile = pathJoin(h.dir, 'Caddyfile')
    // Caddy's defaults otherwise: for an https:// upstream it sends the
    // upstream's address as Host and the browser's in X-Forwarded-Host.
    writeFileSync(
      caddyfile,
      `{
	skip_install_trust
	default_sni ${HOST}
	admin off
}
https://${HOST}:${CPORT} {
	tls internal
	log {
		output stdout
		format json
	}
	reverse_proxy https://host.docker.internal:${SPORT} {
		# The Host Caddy would send had it dialled ${HOST} directly: the server
		# builds /api/v1/info's QUIC URL from it, and host.docker.internal is
		# only how the container reaches the host.
		header_up Host ${HOST}:${SPORT}
		transport http {
			tls_insecure_skip_verify
		}
	}
}
`,
    )
    caddy = { name: `mumble-neo-relay-e2e-${RUN}-${process.pid}` }
    // Copied in rather than bind-mounted: Colima and Docker Desktop share only
    // $HOME with their VM, so a file under macOS's $TMPDIR (/var/folders/…)
    // arrives as an empty directory and the mount fails. docker cp works with
    // any daemon, local or remote.
    // host.docker.internal is the host as the container sees it (Linux Docker
    // 20.10+, Colima and Docker Desktop all map host-gateway); 127.0.0.1 inside
    // the container would be the container itself.
    docker('create', '--rm', '--name', caddy.name, '--add-host', 'host.docker.internal:host-gateway', '-p', `${CPORT}:${CPORT}/tcp`, 'caddy:2')
    docker('cp', caddyfile, `${caddy.name}:/etc/caddy/Caddyfile`)
    docker('start', caddy.name)
    const caddyIp = () => docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', caddy.name)
    caddy.ip = caddyIp()
    let up = false
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(new URL('healthz', caddyUrl), { signal: AbortSignal.timeout(2000) })
        .then((r) => r.ok)
        .catch(() => false)
      if (!up) await sleep(200)
    }
    h.check('Caddy is up and proxies to the server (TCP only, no UDP published)', up, `${caddyUrl} → ${HOST}:${SPORT}, container ${caddy.ip}`)
    // Trust Caddy's X-Forwarded-For/-Host; accept the Caddy origin on the
    // QUIC side too (scenario 5 dials QUIC from a page loaded through it).
    // Caddy's connections reach the server from its container address on
    // Linux, but through the VM's port forwarding, so from loopback, under
    // Colima or Docker Desktop on macOS. Trust both. A browser dialling the
    // server directly sends no X-Forwarded-* headers, so loopback being
    // trusted changes nothing for it.
    serverArgs = ['-trusted-proxies', `${caddy.ip},127.0.0.1,::1`, '-allowed-origins', caddyUrl.replace(/\/$/, '')]
    ctl('restart', ...serverArgs)
    console.log(`   server restarted with ${serverArgs.join(' ')}`)

    // Unreachable QUIC, like a server on a LAN that only its HTTPS proxy exports.
    const hole = await blackHole()
    let mode = 'hole'
    const route = { quic: () => (mode === 'hole' ? `https://${HOST}:${hole.port}/neo/v1` : null) }
    const { peer: alice, ms: ta } = await join('alice', 'alice', route, caddyUrl)
    const { peer: bob } = await join('bob', 'bob', route, caddyUrl)
    h.check('the page came through Caddy', new URL(alice.page.url()).port === String(CPORT), alice.page.url())
    for (const p of [alice, bob]) await isTransport(p, 'relay')
    h.check(`${alice.name} on the relay within 5 s`, ta !== null && ta <= 5000, `${ta} ms`)
    const r = await h.seesAll(alice, [bob.name])
    h.check(`${alice.name} sees ${bob.name}`, r.ok)
    await hearBoth(alice, bob)
    await chat(bob, alice, `through caddy ${RUN}`)

    // An avatar: a blob up from alice, down to bob, all through Caddy.
    await alice.page.locator('.members .member.is-self').first().click({ button: 'right' })
    await alice.page.getByRole('menuitem', { name: 'Change avatar…' }).click()
    await alice.page.setInputFiles('#avatar-file', { name: 'avatar.png', mimeType: 'image/png', buffer: png(96, [230, 40, 160]) })
    await alice.page.getByRole('button', { name: 'Upload', exact: true }).click()
    const uploaded = await alice.page
      .waitForSelector('text=Avatar updated.', { timeout: args.timeout })
      .then(() => true)
      .catch(() => false)
    h.check(`${alice.name} uploads an avatar`, uploaded)
    const pixel = await bob.page
      .waitForFunction(
        (name) => {
          for (const m of document.querySelectorAll('.members .member')) {
            if (!m.textContent?.includes(name)) continue
            const img = m.querySelector('.avatar.has-image img')
            if (!img?.complete || !img.naturalWidth) return null
            const c = document.createElement('canvas')
            c.width = c.height = 1
            const g = c.getContext('2d')
            g.drawImage(img, img.naturalWidth / 2, img.naturalHeight / 2, 1, 1, 0, 0, 1, 1)
            return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)]
          }
          return null
        },
        alice.name,
        { timeout: args.timeout },
      )
      .then((hdl) => hdl.jsonValue())
      .catch(() => null)
    const close3 = (px) => px && Math.abs(px[0] - 230) < 24 && Math.abs(px[1] - 40) < 24 && Math.abs(px[2] - 160) < 24
    h.check(`${bob.name} sees ${alice.name}'s avatar`, close3(pixel), `centre pixel ${JSON.stringify(pixel)}`)

    // The address the server recorded is the one Caddy saw, not Caddy's.
    const log = ctl('log')
    const joined = (name) => [...log.matchAll(new RegExp(`msg="user joined".*name=${name} .*addr=(\\S+)`, 'g'))].at(-1)?.[1] ?? null
    const caddyLog = docker('logs', caddy.name)
    const proxied = caddyLog
      .split('\n')
      .filter((l) => l.includes('"uri":"/api/v1/info"') || l.includes('"uri":"/neo/v1/ws"'))
      .map((l) => {
        try {
          return JSON.parse(l).request.remote_ip
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const addr = joined(alice.name)
    h.check(
      `the server records ${alice.name}'s real address, not the proxy's`,
      !!addr && addr !== caddy.ip && proxied.includes(addr),
      `server: ${addr}; Caddy saw ${[...new Set(proxied)].join(',')}; Caddy is ${caddy.ip}`,
    )
    await noQuicError(alice, bob)

    console.log('\n  5. Recovery: the relay path dies mid-call (Caddy restarts)')
    for (const p of [alice, bob]) await p.page.evaluate(() => (window.__neoMarker = 'still here'))
    const bounce = async (expect) => {
      const t0 = Date.now() // docker restart returns once Caddy is up again
      docker('restart', '-t', '1', caddy.name)
      for (const p of [alice, bob]) {
        const lost = await p.page
          .waitForFunction(() => window.__mumbleNeo?.phase !== 'connected', null, { timeout: 20000 })
          .then(() => true)
          .catch(() => false)
        h.check(`${p.name} notices the relay is gone`, lost)
      }
      const backAt = await Promise.all([alice, bob].map((p) => h.connected(p, 60000).then((ok) => (ok ? Date.now() - t0 : null))))
      for (const [i, p] of [alice, bob].entries()) {
        const back = backAt[i] !== null
        h.check(`${p.name} reconnects by itself`, back, back ? `${(backAt[i] / 1000).toFixed(1)} s after the restart began` : '')
        await isTransport(p, expect)
        h.check(`${p.name}'s page was not reloaded`, (await p.page.evaluate(() => window.__neoMarker).catch(() => null)) === 'still here')
      }
      const r2 = await h.seesAll(alice, [bob.name])
      h.check(`${alice.name} sees ${bob.name} again`, r2.ok)
      await hearBoth(alice, bob, ` again (${expect})`)
    }
    await bounce('relay')
    h.check('Caddy kept its address over the restart', caddyIp() === caddy.ip)
    console.log('   UDP is reachable now (info names the real QUIC address); Caddy restarts again')
    mode = 'pass'
    await bounce('quic')
    for (const p of [alice, bob]) await checkUi(p, 'quic')
    await noQuicError(alice, bob)
    await close(alice, bob)
    hole.close()
    removeCaddy()
  }

  const errs = h.pageErrors(EXPECTED_ERRORS)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  removeCaddy()
  await h.finish('the relay carried join, voice, chat and avatars wherever QUIC could not, and gave way to QUIC when it could.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
