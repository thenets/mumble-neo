/**
 * Real-browser voice test for somebody who has never been here before.
 *
 * voice-e2e.mjs asks whether audio crosses between two browsers. This one asks
 * whether a first-time visitor who just starts talking gets heard, which is
 * decided by the defaults before a single packet moves:
 *
 *   - storage is empty, so every preference is what the app ships with;
 *   - nobody tuned a threshold or knows there is a push-to-talk key;
 *   - the microphone is quiet (carol: about -52 dBFS RMS as captured, with the
 *     browser's AGC off as automatic audio wants it), not a tone at -10 dBFS
 *     that opens any gate. Automatic audio has to lift it to a talking level.
 *
 * It asserts, in order:
 *   1. the first visit runs voice activity (no key to hold);
 *   2. automatic audio brings what the app sends up to a speaking level, and
 *      the gate opens by itself;
 *   3. the other browser hears carol, unprompted, by session and frequency;
 *   4. an ordinary keypress (Space) does not silence her;
 *   5. mute is real silence, unmute brings her back, and she stays audible.
 *
 * Usage: E2E_TARGET=default-voice-e2e.mjs web/integration/run.sh (make e2e-default)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'
import { e2eeStats } from './e2ee-checks.mjs'

const args = { ...parseArgs(), voices: ['alice', 'carol'] }

/** dBFS RMS of what the app sends that counts as "a person talking at a laptop". */
const SPEECH_DB = { min: -45, max: -18 }
/**
 * How long automatic audio may take to get there: it waits for a second of
 * speech, then raises at most 3 dB/s, and carol talks 60% of the time.
 */
const SETTLE_MS = 25_000

/** One line that says which end failed, so a silent run is diagnosable. */
async function diagnosis(h, listener, speaker) {
  const lst = await listener.hook()
  const spk = await speaker.hook()
  const gate = await h.inputLevel(speaker, 2000)
  return (
    `listener recv=${lst?.stats?.datagramsRecv}, speaker sent=${spk?.stats?.datagramsSent} encoded=${spk?.stats?.framesEncoded}, ` +
    `mute=${await h.muted(speaker)}, micMode=${(await speaker.settings())?.micMode}, ` +
    `speaker input=${gate.median === null ? 'nothing' : `${gate.median.toFixed(1)} dBFS`} (app ${spk?.stats?.inputDb?.toFixed?.(1)} dB), ` +
    `gate open ${(gate.openFraction * 100).toFixed(0)}% of samples`
  )
}

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`default-settings voice test against ${h.url}`)

  const carol = await h.join({ name: `carol${RUN}`, voice: 'carol' })
  const alice = await h.join({ name: `alice${RUN}`, voice: 'alice' })

  h.check(
    'the browser started with no saved preferences',
    carol.storageAtStart.length === 0,
    `${carol.storageAtStart.length} key(s): ${carol.storageAtStart.keys.join(', ') || '(none)'}`,
  )

  console.log('\n  what a first-time visitor gets')
  const settings = await carol.settings()
  h.check('the microphone opens when they talk, with no key to hold', (settings?.micMode ?? 'vad') === 'vad', `micMode=${settings?.micMode ?? '(default, not stored)'}`)

  const settleBy = Date.now() + SETTLE_MS
  const talking = (l) => l.appMedian !== null && l.appMedian >= SPEECH_DB.min && l.appMedian <= SPEECH_DB.max
  let level = await h.inputLevel(carol, 3000)
  while (!talking(level) && Date.now() < settleBy) level = await h.inputLevel(carol, 3000)
  h.check(
    'automatic audio brings the microphone to a level a person actually talks at',
    talking(level),
    level.appMedian === null
      ? 'the gate never opened'
      : `sent at ${level.appMedian.toFixed(1)} dBFS (captured at ${level.median?.toFixed(1)} dBFS) after ${((Date.now() - settleBy + SETTLE_MS) / 1000).toFixed(0)} s`,
  )
  h.check(
    'the gate opened by itself while they talked',
    level.openFraction > 0 && (await h.muted(carol)) === false,
    `gate open on ${(level.openFraction * 100).toFixed(0)}% of samples`,
  )

  const seen = await h.seesAll(alice, [carol.name])
  h.check(`${alice.name} sees ${carol.name} in the member list`, seen.ok)

  console.log('\n  can anybody hear her')
  const heard = await h.hearPeer(alice, carol, args.settle)
  h.check(
    `${alice.name} hears ${carol.name} without being asked to`,
    heard.heard,
    heard.heard ? `${heard.peakHz} Hz in session ${heard.session}, ${heard.ratio.toFixed(1)}x` : await diagnosis(h, alice, carol),
  )

  console.log('\n  and an ordinary keypress does not change that')
  await carol.page.keyboard.press('Space')
  await sleep(800)
  const afterKey = await h.hearPeer(alice, carol, args.settle)
  h.check(`${carol.name} is still audible after a keypress`, afterKey.heard, afterKey.heard ? `${afterKey.peakHz} Hz` : await diagnosis(h, alice, carol))

  await h.statsFlowing(alice)
  const hook = await alice.hook()
  const decoded = Object.values(hook?.speakers ?? {}).reduce((n, s) => n + s.framesDecoded, 0)
  h.check(`${alice.name} decoded carol's frames`, decoded > 0, `${decoded} frames, ${hook?.stats?.datagramsRecv} datagrams`)
  const e = await e2eeStats(alice)
  h.check(`…every one of them decrypted and authenticated (end-to-end encrypted)`, e && e.framesOpened > 0 && e.authFailed === 0 && e.replayed === 0, e ? `opened ${e.framesOpened}, keys ${e.keysReceived}` : 'no stats')

  console.log('\n  silence is still a claim the app has to earn')
  await h.setMuted(carol, true)
  await sleep(1500)
  const quiet = await h.waitForSilence(alice, carol, 6000)
  h.check(`${alice.name} stops hearing ${carol.name} once muted`, quiet.silent, `peak rms ${quiet.peakRms.toFixed(4)}`)

  await h.setMuted(carol, false)
  let back = await h.hearPeer(alice, carol, args.settle)
  if (!back.heard) back = await h.hearPeer(alice, carol, args.settle)
  h.check(`${carol.name} is audible again after unmuting`, back.heard, back.heard ? `${back.peakHz} Hz` : await diagnosis(h, alice, carol))

  // Still audible later: a gate that opened once and can never reopen passes
  // everything above by one sample.
  const later = await h.waitForSilence(alice, carol, 8000)
  h.check(`${carol.name} is still audible later in the session`, !later.silent, later.silent ? await diagnosis(h, alice, carol) : `rms ${later.peakRms.toFixed(4)}`)

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('neither browser logged an error', errs.length === 0, `${errs.length} errors`)

  await h.finish('a first-time user on the defaults is heard while they talk.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
