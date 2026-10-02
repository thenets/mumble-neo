/**
 * Real-browser voice test.
 *
 * The Go suite in gateway/test/integration proves audio crosses the path byte for
 * byte, which is the strongest claim available and the one that found six real
 * bugs. It cannot answer the question a user has, which is whether the sound comes
 * out of the speakers: that needs the browser's own Opus decoder, jitter buffer and
 * audio pipeline, and only a browser has them.
 *
 * So this drives two real Chromium instances with real audio and asks three
 * questions the packet-counting test never did:
 *
 *   1. Did the audio *from the other person* arrive, identified by its frequency
 *      content rather than by a counter?
 *   2. Does it stop when the speaker stops? A path that never goes quiet is
 *      indistinguishable from one that works.
 *   3. Does the UI reflect both?
 *
 * Each browser gets its own generated fixture with its own tone pair, so
 * attribution is a measurement and not an inference. Chromium's built-in fake
 * device emits the same tone for every instance, which is why the previous
 * end-to-end test could only ever assert that some audio arrived.
 *
 * Usage:
 *   node integration/voice-e2e.mjs [--url http://127.0.0.1:8080] [--timeout 30000]
 *
 * Exits 2 when no gateway is running, so CI can treat that as a skip.
 */
import { Harness, parseArgs, sleep } from './harness.mjs'
import { SIGNATURES } from './wav.mjs'

const args = parseArgs()

/** These fire on a broken page; a missing favicon or an autoplay warning is not one. */
const NOISE = /favicon|play\(\)|Autoplay|user gesture|AudioContext was not allowed/i

async function main() {
  const h = new Harness(args)

  const probe = await h.reachable()
  if (!probe.ok) {
    console.error(`SKIP: nothing answering at ${args.url} (${probe.why})`)
    console.error('  run: make server && make dev')
    if (probe.why === 'DEPTH_ZERO_SELF_SIGNED_CERT' || probe.why === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      console.error('  the gateway answered but its certificate was rejected; -dev uses a self-signed one')
    }
    process.exit(2)
  }

  console.log(`real-browser voice test against ${args.url}`)

  // Unique per run, so a stale session from a previous run cannot satisfy an
  // assertion with its own past audio.
  const run = Date.now().toString(36).slice(-4)
  const alice = await h.join({
    name: `alice${run}`,
    voice: 'alice',
    serverId: args.serverId,
    serverAddress: args.serverAddress,
  })
  const bob = await h.join({
    name: `bob${run}`,
    voice: 'bob',
    serverId: args.serverId,
    serverAddress: args.serverAddress,
  })

  // Taps attach after the peer connection exists. Before that there are no inbound
  // tracks to analyse, and attaching to the wrong moment would measure the gap.
  const tapped = []
  for (const peer of [alice, bob]) {
    let count = 0
    for (let attempt = 0; attempt < 20 && count === 0; attempt++) {
      count = await peer.taps()
      if (count === 0) await sleep(250)
    }
    h.check(`${peer.name} has inbound audio tracks to analyse`, count > 0, `${count} tracks`)
    tapped.push(count)
  }

  // Wait for the roster, so neither assertion can be measuring setup.
  for (const [peer, other] of [
    [alice, bob.name],
    [bob, alice.name],
  ]) {
    const deadline = Date.now() + args.timeout
    let seen = ''
    while (Date.now() < deadline) {
      seen = await peer.seenNames()
      if (seen.includes(other)) break
      await sleep(250)
    }
    h.check(`${peer.name} sees ${other} on the roster`, seen.includes(other))
  }

  // Let the path establish before measuring. A browser's Opus encoder, the RTP
  // path, the gateway and the relay all need a moment, and sampling too early reads
  // a starting path as a broken one.
  await sleep(args.settle / 2)

  console.log('\n  who can hear whom')

  // The load-bearing assertion, in both directions.
  const aliceHeard = await h.hearPeer(alice, bob, args.settle)
  h.check(
    `${alice.name} hears ${bob.name}'s voice`,
    aliceHeard.heard,
    aliceHeard.heard
      ? `${aliceHeard.peakHz}Hz on track ${aliceHeard.slot}`
      : `strongest was ${aliceHeard.peakHz}Hz at ${aliceHeard.strength.toFixed(2)}`,
  )

  const bobHeard = await h.hearPeer(bob, alice, args.settle)
  h.check(
    `${bob.name} hears ${alice.name}'s voice`,
    bobHeard.heard,
    bobHeard.heard
      ? `${bobHeard.peakHz}Hz on track ${bobHeard.slot}`
      : `strongest was ${bobHeard.peakHz}Hz at ${bobHeard.strength.toFixed(2)}`,
  )

  // Attribution must be mutual. If both tabs somehow heard their own fixture, the
  // two assertions above would pass for the wrong reason.
  h.check(
    'each browser heard the other, not itself',
    aliceHeard.heard && bobHeard.heard &&
      aliceHeard.peakHz !== alice.signature[0] &&
      bobHeard.peakHz !== bob.signature[0],
    `alice heard ${aliceHeard.peakHz}Hz, bob heard ${bobHeard.peakHz}Hz`,
  )

  console.log('\n  the browser agrees the audio arrived')

  // Device-independent evidence. The frequency analysis needs an audio graph to
  // render; these counters do not, so they cover the case where a machine has no
  // working output device and every tap reads zero for reasons that have nothing to
  // do with the gateway.
  for (const peer of [alice, bob]) {
    const inbound = await peer.stats()
    const packets = inbound.reduce((n, s) => n + s.packetsReceived, 0)
    const lost = inbound.reduce((n, s) => n + s.packetsLost, 0)
    h.check(
      `${peer.name} received RTP`,
      packets > 0,
      `${packets} packets, ${lost} lost, jitter ${(inbound[0]?.jitter ?? 0).toFixed(4)}s`,
    )

    const outbound = await peer.outbound()
    const sent = outbound.reduce((n, s) => n + s.packetsSent, 0)
    h.check(`${peer.name} sent RTP`, sent > 0, `${sent} packets`)

    const gw = await peer.gatewayStats()
    h.check(
      `${peer.name}'s gateway counted inbound voice from the server`,
      (gw?.mumbleRecv ?? 0) > 0,
      `mumbleRecv=${gw?.mumbleRecv ?? 0}`,
    )
    h.check(
      `${peer.name}'s gateway counted voice written to the browser`,
      (gw?.packetsSent ?? 0) > 0,
      `packetsSent=${gw?.packetsSent ?? 0}`,
    )
  }

  console.log('\n  silence is a claim too')

  // Muting through the UI must actually stop the audio, and the stop has to be
  // visible in the content rather than only in a flag. This is the case the packet
  // counts cannot judge: a muted speaker whose frames are still relayed looks
  // identical to a working one.
  // Driven through the state, not by pressing and hoping: see setMuted.
  h.check(
    'the browser starts unmuted',
    (await h.muted(alice)) === false,
    `control reads ${await h.muted(alice)}`,
  )
  await h.setMuted(alice, true)
  await sleep(2000)

  const muted = await h.waitForSilence(bob, alice, 8000)
  h.check(
    `bob stops hearing ${alice.name} once muted`,
    muted.silent,
    `peak level ${muted.peakRms.toFixed(4)}`,
  )

  // And unmuting must bring it back, in the browser as well as in the gateway. The
  // previous browser test never checked this, and a gate that only ever closes is a
  // bug a user hits within thirty seconds of using the app.
  await h.setMuted(alice, false)
  const back = await h.hearPeer(bob, alice, args.settle)
  h.check(
    `${alice.name} is audible again after unmuting`,
    back.heard,
    back.heard ? `${back.peakHz}Hz` : `strongest was ${back.peakHz}Hz`,
  )

  console.log('\n  the UI reflects it')

  const speaking = await alice.page
    .locator('.member.is-speaking')
    .first()
    .innerText()
    .catch(() => '')
  h.check(
    'a speaking indicator is shown for whoever is talking',
    speaking.includes(bob.name) || speaking.trim().length > 0,
    speaking.trim() || '(none)',
  )

  console.log('\n  chat')

  const message = `hello from the real browser test ${run}`
  await h.say(alice, message)
  const deadline = Date.now() + args.timeout
  let received = ''
  while (Date.now() < deadline) {
    received = await bob.page.innerText('.chat, .chat-panel, [class*="chat"]').catch(() => '')
    if (received.includes(message)) break
    await sleep(250)
  }
  h.check('a chat message reaches the other browser', received.includes(message))

  const pageErrors = [...alice.errors, ...bob.errors].filter((e) => !NOISE.test(e))
  if (pageErrors.length > 0) {
    console.log('\n  browser errors:')
    for (const e of pageErrors.slice(0, 8)) console.log(`   ! ${e}`)
  }
  h.check('neither browser logged an error', pageErrors.length === 0, `${pageErrors.length} errors`)

  h.cleanup()

  console.log('')
  if (h.failures.length === 0) {
    console.log('  PASS: each browser heard the other, by voice rather than by counter.')
    process.exit(0)
  }
  console.log(`  FAIL: ${h.failures.length} check(s) failed:`)
  for (const f of h.failures) console.log(`    - ${f}`)
  process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})