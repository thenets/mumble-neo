/**
 * The iPhone app on the iOS simulator against a real server and real web
 * clients: voice both ways, end-to-end encrypted, on QUIC and on the relay,
 * chat, a whisper and a shout, recovery after a server restart, identity,
 * avatars and comments, push to talk, mute and deafen, camera video.
 *
 * The steps live in web/integration/native-e2e.mjs, shared with the macOS,
 * Windows and Linux suites, and run in the Mac's order; the app runs its
 * test mode (NeoTestMode, as the Mac's) through the IosSimulator transport:
 * `simctl launch --console` for its lines, a FIFO in its container for the
 * commands, screenshots of the simulator's screen. Test mode keeps the app
 * off the Keychain and the microphone (an in-memory identity; the
 * NEO_TEST_TONE_HZ sine instead of the microphone, so no permission prompt
 * and the host's microphone untouched), and the transport sets
 * NEO_TEST_SILENT=1: the app plays nothing through the Mac's speakers while
 * its recording still has what it hears.
 *
 * A simulator runs one instance of an app, and the camera and identity
 * steps run two at once: IOS_SIM_IDS lists two booted simulators with the
 * app installed (make ios-e2e boots $(IOS_SIM) and $(IOS_SIM)-2). The relay
 * step's app is quit after its step (the Mac leaves it running to the end),
 * so two are enough.
 *
 * Screenshots go to .gate/logs/ios-e2e/ (and ios-lane3-1, -lane3-5,
 * ios-camera).
 *
 * Usage: make ios-e2e (IOS_E2E_PORT for the server's port), or
 *   IOS_SIM_IDS=<udid>,<udid> E2E_TARGET=../../ios/test/e2e-voice.mjs web/integration/run.sh
 */
import { Harness, parseArgs, serverCtl } from '../../web/integration/harness.mjs'
import {
  IosSimulator, runNativeSuite, stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera,
} from '../../web/integration/native-e2e.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

/** After step 5: quit the relay app and close its web client, freeing a simulator. */
async function closeRelay(ctx) {
  const { h } = ctx
  const relay = ctx.state.relay
  if (relay && !relay.exit) {
    const r = await relay.quit()
    h.check('the relay app quits cleanly on "quit"', r.code === 0, `exit ${r.code ?? r.signal}`)
  }
  await ctx.state.carol?.close()
  ctx.state.relay = null
  ctx.state.carol = null
}

async function main() {
  const ids = (process.env.IOS_SIM_IDS ?? '').split(',').filter(Boolean)
  if (ids.length < 2) {
    console.log('SKIP: the iPhone end-to-end suite needs two booted simulators with the app installed (IOS_SIM_IDS); run: make ios-e2e')
    process.exit(2)
  }
  IosSimulator.devices = ids
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: e2e-voice needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  await runNativeSuite({
    h,
    args,
    ctl,
    transport: () => new IosSimulator(),
    prefix: 'ios',
    name: 'ios',
    title: `iPhone app e2e against ${h.url} (simulators: ${ids.join(', ')})`,
    steps: [stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay, closeRelay, stepIdentity, stepAvatars, stepVoiceControls, stepCamera],
    pass: 'the iPhone app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, whispers, recovers from a server restart, and sends and watches cameras',
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
