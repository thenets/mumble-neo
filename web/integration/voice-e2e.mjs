/**
 * Real-browser voice test: two people hear each other, by voice.
 *
 * The Go integration suite proves bytes cross the server. Only a browser can
 * prove the sound comes out: WebCodecs Opus, the engine worker, the jitter
 * buffer and the 'neo-playback' worklet. Each browser captures its own fixture
 * (wav.mjs: alice 440+1760 Hz, bob 660+2640 Hz), and the tap (tap.mjs) measures
 * each speaker's playback node by session, so "alice hears bob" is a
 * measurement of bob's tones in the slot that belongs to bob.
 *
 * It asks:
 *   1. does each hear the other (session and frequency agree)?
 *   2. do the counters agree (datagrams both ways, frames decoded per speaker)?
 *   3. does muting produce silence, and unmuting bring the voice back?
 *   4. does the UI show who is talking, and does chat cross?
 *   5. is the voice end-to-end encrypted: did every frame each browser played
 *      authenticate, and is what the server relayed something a real Opus
 *      decoder cannot turn back into the speaker's voice (docs/e2ee.md)?
 *
 * Usage: web/integration/run.sh (default target), or
 *   node integration/voice-e2e.mjs --url https://host:port/
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'
import { checkHookHasNoKeys, checkServerSawCiphertext, e2eeStats, sessionOf } from './e2ee-checks.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`real-browser voice test against ${h.url}`)

  const alice = await h.join({ name: `alice${RUN}`, voice: 'alice' })
  const bob = await h.join({ name: `bob${RUN}`, voice: 'bob' })

  for (const [peer, other] of [[alice, bob], [bob, alice]]) {
    const r = await h.seesAll(peer, [other.name])
    h.check(`${peer.name} sees ${other.name} in the member list`, r.ok)
  }

  console.log('\n  who can hear whom')
  const aliceHeard = await h.hearPeer(alice, bob, args.settle)
  h.check(
    `${alice.name} hears ${bob.name}'s voice`,
    aliceHeard.heard,
    `${aliceHeard.peakHz} Hz in session ${aliceHeard.session} (${aliceHeard.name || '?'}), ${aliceHeard.ratio.toFixed(1)}x the other tones, rms ${aliceHeard.rms.toFixed(3)}`,
  )
  const bobHeard = await h.hearPeer(bob, alice, args.settle)
  h.check(
    `${bob.name} hears ${alice.name}'s voice`,
    bobHeard.heard,
    `${bobHeard.peakHz} Hz in session ${bobHeard.session} (${bobHeard.name || '?'}), ${bobHeard.ratio.toFixed(1)}x the other tones, rms ${bobHeard.rms.toFixed(3)}`,
  )

  console.log('\n  the counters agree')
  for (const peer of [alice, bob]) {
    await h.statsFlowing(peer)
    const hook = await peer.hook()
    const s = hook?.stats
    h.check(`${peer.name} is connected over QUIC`, hook?.phase === 'connected' && s?.connected && s?.transport === 'quic', `phase=${hook?.phase}`)
    h.check(`${peer.name} sent and received datagrams`, (s?.datagramsSent ?? 0) > 0 && (s?.datagramsRecv ?? 0) > 0, `sent=${s?.datagramsSent} recv=${s?.datagramsRecv} encoded=${s?.framesEncoded}`)
    const decoded = Object.values(hook?.speakers ?? {}).reduce((n, sp) => n + sp.framesDecoded, 0)
    h.check(`${peer.name} decoded frames from a speaker`, decoded > 0, `${decoded} frames`)
    const levels = Object.values(hook?.speakers ?? {}).map((sp) => sp.levelDb)
    h.check(`${peer.name} levels its speakers (automatic playback, the default)`, levels.length > 0 && levels.every((l) => typeof l === 'number'), `levelDb ${levels.join(', ')}`)
    h.check(`${peer.name} has a fingerprint`, /^[0-9a-f]{64}$/.test(hook?.identity?.fingerprint ?? ''))
    h.check(`${peer.name} reports fallbackStream`, typeof s?.fallbackStream === 'boolean', `fallbackStream=${s?.fallbackStream}`)
  }

  console.log('\n  end-to-end encrypted')
  for (const [peer, other] of [[alice, bob], [bob, alice]]) {
    const e = await e2eeStats(peer)
    h.check(
      `${peer.name} opened ${other.name}'s frames, and none failed authentication`,
      e && e.framesOpened > 0 && e.authFailed === 0 && e.replayed === 0 && e.wrongContext === 0,
      e ? `opened ${e.framesOpened}, sealed ${e.framesSealed}, keys in ${e.keysReceived} out ${e.keysSent}, auth failed ${e.authFailed}, no key ${e.noKey}` : 'no stats',
    )
    h.check(`${peer.name} verified ${other.name}'s agreement key`, e && e.peersVerified >= 1 && e.peersFailed === 0, e ? `${e.peersVerified} verified` : '')
    await checkHookHasNoKeys(h, peer)
  }
  await checkServerSawCiphertext(h, bob, alice, await sessionOf(bob, alice.name))
  await checkServerSawCiphertext(h, alice, bob, await sessionOf(alice, bob.name))

  console.log('\n  silence is a claim too')
  h.check('the browser starts unmuted', (await h.muted(alice)) === false)
  await h.setMuted(alice, true)
  await sleep(1500)
  const quiet = await h.waitForSilence(bob, alice, 6000)
  h.check(`${bob.name} stops hearing ${alice.name} once muted`, quiet.silent, `peak rms ${quiet.peakRms.toFixed(4)}`)
  const stillBob = await h.hearPeer(alice, bob, 8000)
  h.check(`${alice.name} still hears ${bob.name} while muted (mute is not deafen)`, stillBob.heard)

  await h.setMuted(alice, false)
  const back = await h.hearPeer(bob, alice, args.settle)
  h.check(`${alice.name} is audible again after unmuting`, back.heard, `${back.peakHz} Hz, ${back.ratio.toFixed(1)}x`)

  await h.setDeafened(alice, true)
  h.check(`deafening leaves ${alice.name} unmuted`, (await h.muted(alice)) === false)
  const deafTalk = await h.hearPeer(bob, alice, args.settle)
  h.check(`${bob.name} still hears ${alice.name} while she is deafened (deafen is not mute)`, deafTalk.heard, `${deafTalk.peakHz} Hz, ${deafTalk.ratio.toFixed(1)}x`)
  await h.setDeafened(alice, false)

  console.log('\n  the UI reflects it')
  const speaking = await alice.page
    .waitForSelector('.member.is-speaking', { timeout: 8000 })
    .then((e) => e.innerText())
    .catch(() => '')
  h.check('a speaking indicator is shown for whoever is talking', speaking.trim().length > 0, speaking.trim().split('\n')[0] || '(none)')

  console.log('\n  chat')
  const message = `hello from the real browser test ${RUN}`
  await h.say(alice, message)
  const got = await bob.page
    .waitForFunction((m) => document.body.innerText.includes(m), message, { timeout: args.timeout })
    .then(() => true)
    .catch(() => false)
  h.check('a chat message reaches the other browser', got)

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('neither browser logged an error', errs.length === 0, `${errs.length} errors`)

  await h.finish('each browser heard the other, by voice and by session.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
