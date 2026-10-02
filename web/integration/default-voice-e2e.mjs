/**
 * Real-browser voice test for a user who has never been here before.
 *
 * voice-e2e.mjs answers "does audio cross the path between two browsers". This one
 * answers the question that produced the bug report instead: *does a person who has
 * just deployed this, opened it for the first time, and started talking get heard?*
 *
 * The two are not the same question, and the difference is everything a default
 * configuration decides before a single packet moves:
 *
 *   - the storage is empty, so every preference is whatever the app ships with;
 *   - nobody has opened the settings page, so no threshold has been tuned;
 *   - nobody is holding a key, because a first-time user does not know there is a
 *     key to hold;
 *   - and the microphone is a fixture at the level a laptop mic actually produces,
 *     not a tone twenty decibels louder.
 *
 * The last one is why the loud fixtures are worth keeping but not worth trusting on
 * their own. A tone at -10 dBFS opens a voice-activity gate that ordinary speech
 * never reaches, so a gate that is far too high still passes, and a level that is
 * fine in the file can be moved thirty decibels by the gain control sitting between
 * the file and the encoder. The level this test measures is the one the browser
 * actually captured, not the one in the fixture.
 *
 * What it asserts, in order:
 *
 *   1. a first-time visitor runs on settings that do not need a hotkey;
 *   2. the other browser hears them, at a realistic input level, unprompted;
 *   3. an ordinary keypress does not leave them permanently unable to talk;
 *   4. muting still produces real silence, and unmuting still brings the voice back
 *      -- the negative cases, which are what a gate that simply fails open would
 *      get wrong.
 *
 * Usage:
 *   node integration/default-voice-e2e.mjs [--url http://127.0.0.1:8080] [--timeout 30000]
 *
 * Exits 2 when no gateway is running, so CI can treat that as a skip.
 */
import { Harness, parseArgs, sleep } from './harness.mjs'

const args = { ...parseArgs(), voices: ['alice', 'carol'] }

/** These fire on a broken page; a missing favicon or an autoplay warning is not one. */
const NOISE = /favicon|play\(\)|Autoplay|user gesture|AudioContext was not allowed/i

/**
 * The level a person talking at a laptop produces, in dBFS RMS at the capture.
 *
 * Wide on purpose. The claim being tested is "this is an ordinary speaking level,
 * not a tone at minus ten", and the exact number moves with the browser's gain
 * control and the machine it runs on. What would be a bug is a fixture that reads
 * near zero, or one loud enough that any gate threshold would open.
 */
const SPEECH_DB = { min: -45, max: -18 }

/**
 * diagnosis renders a failure in one line.
 *
 * A browser test that says only "nothing was heard" leaves the reader guessing
 * between a broken gateway, a muted browser and a machine that was too busy to
 * render audio, and those have nothing in common. So the line carries both ends:
 *
 *   - the listener's own capture. Her fixture is loud and runs for minutes, so a
 *     reading at the floor there means nothing was being captured or rendered on
 *     this machine at all -- a busy CI box -- and says nothing about the app.
 *   - the speaker's capture and track. Under a voice-activity gate the track is
 *     legitimately closed between phrases, so the track flag on its own is not a
 *     verdict; a track that never opens while the microphone is loud is.
 */
async function diagnosis(h, listener, speaker) {
  const inbound = (await listener.stats()).reduce((n, s) => n + s.packetsReceived, 0)
  const here = await listener.micLevel()
  const gate = await h.inputLevel(speaker, 2000)
  return (
    `RTP in=${inbound}, mute control=${await h.muted(speaker)}, ` +
    `micMode=${(await speaker.settings())?.micMode}, ` +
    `listener input=${here.db?.toFixed(1)} dBFS, ` +
    `speaker input=${gate.median === null ? 'nothing' : `${gate.median.toFixed(1)} dBFS`} ` +
    `with the gate open ${(gate.openFraction * 100).toFixed(0)}% of the time`
  )
}

async function main() {
  const h = new Harness(args)

  const probe = await h.reachable()
  if (!probe.ok) {
    console.error(`SKIP: nothing answering at ${args.url} (${probe.why})`)
    console.error('  run: make server && make dev')
    process.exit(2)
  }

  console.log(`default-settings voice test against ${args.url}`)

  // carol is the person in the bug report: defaults, a quiet microphone, and no idea
  // that this application has a push-to-talk key. alice is there to hear her, and
  // runs on the ordinary loud fixture so the two measurements do not depend on each
  // other.
  const run = Date.now().toString(36).slice(-4)
  const carol = await h.join({
    name: `carol${run}`,
    voice: 'carol',
    serverId: args.serverId,
    serverAddress: args.serverAddress,
  })
  const alice = await h.join({
    name: `alice${run}`,
    voice: 'alice',
    serverId: args.serverId,
    serverAddress: args.serverAddress,
  })

  // Fresh storage, stated as a check rather than assumed. A stale payload from an
  // earlier run would quietly turn this into a test of somebody's preferences.
  h.check(
    'the browser started with no saved preferences',
    carol.storageAtStart.length === 0,
    `${carol.storageAtStart.length} key(s): ${carol.storageAtStart.keys.join(', ') || '(none)'}`,
  )

  console.log('\n  what a first-time visitor gets')

  const settings = await carol.settings()
  h.check(
    'the microphone opens when they talk, with no key to hold',
    settings?.micMode === 'vad',
    `default mic activation is ${settings?.micMode ?? '(unknown)'}`,
  )

  // The capture level, measured by the browser rather than assumed from the file.
  // The gain control moves it by tens of decibels, so a fixture that looks loud on
  // disk can be quiet in the app, and vice versa.
  const level = await h.inputLevel(carol, 4000)
  h.check(
    'the microphone is at a level a person actually talks at',
    level.median !== null && level.median >= SPEECH_DB.min && level.median <= SPEECH_DB.max,
    level.median === null
      ? 'nothing above the noise floor at all'
      : `median ${level.median.toFixed(1)} dBFS, peak ${level.peak.toFixed(1)} dBFS over ${level.frames} frames`,
  )
  h.check(
    'the gate opened the microphone by itself while they talked',
    level.openFraction > 0 && (await h.muted(carol)) === false,
    `outgoing track enabled on ${(level.openFraction * 100).toFixed(0)}% of samples, mute control reads ${await h.muted(carol)}`,
  )

  // Wait for the roster and the inbound tracks, so neither assertion below can be
  // measuring setup.
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await alice.taps()) > 0) break
    await sleep(250)
  }
  const seen = await alice.seenNames()
  h.check(`${alice.name} sees ${carol.name} on the roster`, seen.includes(carol.name), seen.trim())

  await sleep(args.settle / 2)

  console.log('\n  can anybody hear her')

  // The load-bearing one: nobody pressed anything.
  const heard = await h.hearPeer(alice, carol, args.settle)
  h.check(
    `${alice.name} hears ${carol.name} without being asked to`,
    heard.heard,
    heard.heard
      ? `${heard.peakHz}Hz on track ${heard.slot} at ${heard.strength.toFixed(2)}`
      : `strongest was ${heard.peakHz}Hz at ${heard.strength.toFixed(2)}`,
  )

  console.log('\n  and an ordinary keypress does not change that')

  // Every user presses the space bar at some point: to try the push-to-talk key the
  // settings page advertises, to page down, to dismiss something. In a mode where
  // the microphone is the gate's to open, that key does nothing at all; in a mode
  // that requires a key held, the release closes the microphone and nothing in the
  // app ever opens it again. Both readings are the same to the user afterwards:
  // they talk, and nobody hears them.
  await carol.page.keyboard.press('Space')
  await sleep(800)

  const afterKey = await h.hearPeer(alice, carol, args.settle)
  h.check(
    `${carol.name} is still audible after a keypress`,
    afterKey.heard,
    afterKey.heard
      ? `${afterKey.peakHz}Hz at ${afterKey.strength.toFixed(2)}`
      : `strongest was ${afterKey.strength.toFixed(2)}; ${await diagnosis(h, alice, carol)}`,
  )

  // The counters, because a frequency measurement needs an audio graph that renders
  // and these do not. A headless browser with no working output device would read
  // zero everywhere for reasons that have nothing to do with the gateway.
  const inbound = await alice.stats()
  h.check(
    `${alice.name} received RTP carrying carol's voice`,
    inbound.reduce((n, s) => n + s.packetsReceived, 0) > 0,
    `${inbound.reduce((n, s) => n + s.packetsReceived, 0)} packets received`,
  )
  const gw = await alice.gatewayStats()
  h.check(
    `${alice.name}'s gateway counted voice relayed from the server`,
    (gw?.mumbleRecv ?? 0) > 0,
    `mumbleRecv=${gw?.mumbleRecv ?? 0}`,
  )

  console.log('\n  silence is still a claim the app has to earn')

  // A gate that never closes passes everything above, so the negative case is not
  // optional. Driven through the mute control rather than by pressing a key and
  // hoping: see setMuted.
  await h.setMuted(carol, true)
  // Let the path drain before asking whether it is quiet. The mute control and the
  // roster are instant, but audio already inside the gateway's UDP socket, the
  // relay and the receiving browser's jitter buffer is not, and the receiving
  // analyser holds an 85ms window. voice-e2e.mjs waits here for the same reason.
  await sleep(2000)
  const quiet = await h.waitForSilence(alice, carol, 8000)
  h.check(
    `${alice.name} stops hearing ${carol.name} once muted`,
    quiet.silent,
    `peak level ${quiet.peakRms.toFixed(4)}`,
  )

  await h.setMuted(carol, false)
  // Retried once. This is the last thing the run does, so it is also the first
  // thing a busy machine gets to starve, and a starved capture reads as exact
  // silence on *both* ends -- which no fault in this app can produce, because the
  // two microphones are independent devices feeding independent fixtures. The
  // diagnosis below says which case it was, so a real failure stays visible.
  let back = await h.hearPeer(alice, carol, args.settle)
  if (!back.heard) back = await h.hearPeer(alice, carol, args.settle)
  h.check(
    `${carol.name} is audible again after unmuting`,
    back.heard,
    back.heard
      ? `${back.peakHz}Hz`
      : `strongest was ${back.strength.toFixed(2)}; ${await diagnosis(h, alice, carol)}`,
  )

  // ...and still audible a minute later, which a gate that opened once and then
  // could never reopen would pass by exactly one sample.
  //
  // The failure this catches is the quiet one. A voice-activity gate that closes
  // the track it is measuring starves its own input, and a threshold set above the
  // level the microphone settles at never reopens at all. Both look identical from
  // the outside: an open socket, RTP in both directions, silence. Hearing them once
  // proves nothing; hearing them on demand afterwards is the difference between a
  // path and a coincidence.
  const later = await h.waitForSilence(alice, carol, 8000)
  h.check(
    `${carol.name} is still audible a minute into the session`,
    !later.silent,
    later.silent ? `nothing for 8s; ${await diagnosis(h, alice, carol)}` : `heard again at rms ${later.peakRms.toFixed(4)}`,
  )

  const pageErrors = [...carol.errors, ...alice.errors].filter((e) => !NOISE.test(e))
  if (pageErrors.length > 0) {
    console.log('\n  browser errors:')
    for (const e of pageErrors.slice(0, 8)) console.log(`   ! ${e}`)
  }
  h.check('neither browser logged an error', pageErrors.length === 0, `${pageErrors.length} errors`)

  h.cleanup()

  console.log('')
  if (h.failures.length === 0) {
    console.log('  PASS: a first-time user on the defaults is heard while they talk.')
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
