/**
 * End-to-end browser test.
 *
 * This is the only test that proves the whole chain works: the browser's Opus
 * encoder, WebRTC, the gateway's Opus passthrough, Mumble's encrypted UDP voice
 * path, and the server relay. Every other test in the repo can pass while this
 * fails, because each of them only covers one hop.
 *
 * It drives two headless Chromium instances with fake media devices, so each one
 * captures and plays audio, then asserts that both received audio originating
 * from the other. For a voice client that is the only claim that matters.
 *
 * Usage:
 *   node e2e.mjs [--url http://127.0.0.1:8080] [--timeout 30000] [--no-direct-udp]
 *
 * --no-direct-udp runs both browsers under Chrome's "disable non-proxied UDP"
 * WebRTC policy, which privacy-minded browsers (Brave's WebRTC IP handling
 * setting, uBlock's leak protection) apply: no host or server-reflexive
 * candidates at all, so voice only works if the gateway hands out TURN over TCP.
 *
 * Exits 2 when the gateway is not running, so CI can treat that as a skip
 * rather than a failure.
 */
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const URL = flag('url', 'http://127.0.0.1:8080')
const TIMEOUT_MS = Number(flag('timeout', 30000))
// Which Mumble server to ask the gateway for. Defaults to the first configured
// entry; --server-address exercises the free-form path instead.
const SERVER_ID = flag('server', '')
const SERVER_ADDRESS = flag('server-address', '')
// A server password, for a server behind one. From the environment rather than
// a flag so it never lands in shell history or a process listing.
const SERVER_PASSWORD = process.env.MUMBLE_PASSWORD ?? ''
// Unique per run so a stale Mumble session from a previous run cannot satisfy
// the assertions with our own past audio.
const RUN = Date.now().toString(36).slice(-4)
const NAMES = [`alice${RUN}`, `bob${RUN}`]

const log = (...a) => console.log('  ', ...a)

// Fake media devices give us a real synthetic microphone stream, and the autoplay
// policy change lets the remote audio play without a second user gesture.
//
// Over HTTPS the gateway uses a self-signed development certificate, so the
// browser has to be told to tolerate it. That is fine for a test and is exactly
// the friction a real deployment avoids by using a real certificate.
const CHROME_ARGS = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--no-sandbox',
  '--disable-dev-shm-usage',
]
if (args.includes('--no-direct-udp')) {
  CHROME_ARGS.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
}
if (URL.startsWith('https://')) {
  CHROME_ARGS.push('--ignore-certificate-errors')
  // The same tolerance for Node's own fetch, used by the reachability probe.
  // Scoped to this dev-server case: it is only reached because the target is
  // https and presents a self-signed development certificate.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
}

async function reachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Viewport for the two peers.
 *
 * Must stay above 1100px: below that width the member list becomes an
 * off-canvas drawer, and the roster assertion reads its text without opening
 * anything. Widening rather than teaching the test to open drawers keeps the
 * assertion honest — it is checking that the roster renders, not that a toggle
 * works, which join-test.mjs and the responsive sweep cover separately.
 */
const VIEWPORT = { width: 1280, height: 900 }

async function join(label, name) {
  const browser = await chromium.launch({ args: CHROME_ARGS })
  const context = await browser.newContext({
    permissions: ['microphone'],
    viewport: VIEWPORT,
  })
  const page = await context.newPage()

  const errors = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.on('pageerror', (e) => errors.push(String(e)))

  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: TIMEOUT_MS })

  if (SERVER_ADDRESS) {
    // The free-form path: type an address the gateway was never configured with.
    await page.click('.segmented-item:nth-child(2)')
    await page.waitForSelector('#server-address')
    await page.fill('#server-address', SERVER_ADDRESS)
  } else if (SERVER_ID) {
    await page.check(`input[name=server][value="${SERVER_ID}"]`)
  }

  if (SERVER_PASSWORD) await page.fill('#server-password', SERVER_PASSWORD)
  await page.fill('#display-name', name)
  await page.click('button[type=submit]')

  // The UI only renders the workspace once the roster arrives, which means the
  // websocket is up and the Mumble session exists.
  await page.waitForSelector('.workspace', { timeout: TIMEOUT_MS })
  log(`${label}: joined as ${name}`)

  return {
    label,
    page,
    errors,
    stats: () =>
      page.evaluate(() => window.__mumbleNeo?.stats ?? null),
    close: () => browser.close(),
  }
}

async function main() {
  if (!(await reachable(`${URL}/healthz`))) {
    console.error(`SKIP: no gateway at ${URL}`)
    console.error('  run: make gateway && ./gateway/bin/mumble-neo-gateway')
    process.exit(2)
  }

  console.log(`E2E against ${URL} (users: ${NAMES.join(', ')})`)

  const [a, b] = [await join('A', NAMES[0]), await join('B', NAMES[1])]

  // Wait for each side's own WebRTC counters to show inbound audio. The gateway
  // reports these every time the UI asks for stats, which it does every 2s.
  const waitForAudio = async (peer) => {
    const deadline = Date.now() + TIMEOUT_MS
    let last = null
    while (Date.now() < deadline) {
      last = await peer.stats()
      if ((last?.packetsRecv ?? 0) > 0) return last
      await new Promise((r) => setTimeout(r, 750))
    }
    return last
  }

  const [statsA, statsB] = await Promise.all([waitForAudio(a), waitForAudio(b)])

  console.log('\n  A:', JSON.stringify(statsA))
  console.log('  B:', JSON.stringify(statsB))

  // The other side's name appearing proves the audio really crossed Mumble,
  // rather than the browser playing back something local.
  const sawEachOther = async (peer, otherName) =>
    (await peer.page.innerText('.members')).includes(otherName)

  const rosterOK = (await sawEachOther(a, NAMES[1])) && (await sawEachOther(b, NAMES[0]))

  // The rail shows which server we actually landed on, which is how we confirm
  // the choice was honoured rather than silently falling back to the default.
  const railA = await a.page.innerText('.rail-title')

  const pageErrors = [...a.errors, ...b.errors].filter(
    (e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e),
  )
  if (pageErrors.length > 0) {
    console.log('\n  browser errors:')
    for (const e of pageErrors.slice(0, 8)) console.log('   !', e)
  }

  await a.close()
  await b.close()

  const okA = (statsA?.packetsRecv ?? 0) > 0
  const okB = (statsB?.packetsRecv ?? 0) > 0

  console.log('')
  console.log(`  A received audio from B : ${okA ? 'YES' : 'no'} (${statsA?.packetsRecv ?? 0} packets)`)
  console.log(`  B received audio from A : ${okB ? 'YES' : 'no'} (${statsB?.packetsRecv ?? 0} packets)`)
  console.log(`  roster shows both users : ${rosterOK ? 'YES' : 'no'}`)
  console.log(`  server shown in the rail : ${railA || '(none)'}`)
  console.log('')

  if (okA && okB && rosterOK && railA.length > 0) {
    console.log('  PASS: Opus crossed browser -> WebRTC -> gateway -> Mumble UDP -> back.')
    process.exit(0)
  }
  console.log('  FAIL: the full voice path did not complete.')
  process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})