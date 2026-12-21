/**
 * Native Android voice, chat, reconnect, identity, blobs and cameras against
 * the real server and web client. ANDROID_SERIALS names two dedicated
 * emulators with the debug app installed under user 0.
 */
import { Harness, parseArgs, serverCtl } from '../../web/integration/harness.mjs'
import {
  runNativeSuite, stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera,
} from '../../web/integration/native-e2e.mjs'
import { AndroidEmulator } from './emulator.mjs'

async function closeRelay({ h, state }) {
  if (state.relay && !state.relay.exit) {
    const result = await state.relay.quit()
    h.check('the relay app quits cleanly on "quit"', result.code === 0, `exit ${result.code ?? result.signal}`)
  }
  await state.carol?.close()
  state.relay = null
  state.carol = null
}

async function main() {
  const serials = (process.env.ANDROID_SERIALS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  if (new Set(serials).size < 2 || !serials.every((serial) => /^emulator-\d+$/.test(serial))) {
    console.error('ANDROID_SERIALS must name two dedicated booted emulators with the debug app installed.')
    process.exit(2)
  }
  AndroidEmulator.devices = [...new Set(serials)]
  const args = { ...parseArgs(), voices: ['alice', 'bob'] }
  const h = new Harness(args)
  const ctl = serverCtl()
  if (!ctl) {
    console.error('Run this suite through web/integration/run.sh (E2E_SERVER_CTL is required).')
    process.exit(2)
  }
  await h.requireServer()
  await runNativeSuite({
    h, args, ctl,
    transport: () => new AndroidEmulator(),
    prefix: 'android', name: 'android',
    title: `Android app e2e against ${h.url}`,
    steps: [stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay, closeRelay,
      stepIdentity, stepAvatars, stepVoiceControls, stepCamera],
    pass: 'Android joins using QUIC and relay, exchanges encrypted voice and chat, reconnects, links accounts, and sends and watches cameras',
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
