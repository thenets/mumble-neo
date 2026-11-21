/**
 * The native macOS app against a real server and a real web client: voice
 * both ways, end-to-end encrypted, on QUIC and on the relay, a whisper, and
 * recovery after a server restart.
 *
 * It runs only inside the mumble-neo-mac Tart VM (MACOS_GATE=1, make
 * macos-e2e): the app opens audio devices and windows, which must never
 * happen on a developer's Mac. Test mode keeps the app off the Keychain and
 * the microphone (a fresh in-memory identity; NEO_TEST_TONE_HZ replaces the
 * microphone with a sine), so the VM needs no prompts answered either.
 *
 * The steps live in web/integration/native-e2e.mjs, shared with the Windows
 * suite; here the app is a child process (LocalProcess: test mode on its
 * stdin and stdout, screencapture -l of its window). In order:
 *
 *   1. QUIC: the app and a web client hear each other, ciphertext only on
 *      the server; 2. chat (lane 3.1).
 *   3. Whisper from another channel; 3b. shout, a held target key,
 *      listening and local volume (lane 3.3).
 *   4. Server restart while in Side and self-muted: Restore puts it back.
 *   5. Relay forced on both sides.
 *   Identity: register, a link code, the admin token (lane 3.4).
 *   6. Avatars and comments (lane 3.5).
 *   7. Push to talk, mute, deafen (lane 3.2).
 *   8. Camera video: the app's synthetic camera to a web client and
 *      a second app, the web client's camera to the app, screenshots of the
 *      grid in light and dark (.gate/logs/macos-camera/).
 *
 * Every app instance must quit cleanly (stdin "quit", exit 0).
 * Screenshots go to .gate/logs/macos-e2e/ (and -lane3-1, -lane3-5).
 *
 * Usage (in the VM): make macos-e2e, or
 *   E2E_TARGET=../../macos/test/e2e-voice.mjs web/integration/run.sh
 * MACOS_APP overrides the app binary.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { Harness, parseArgs, serverCtl } from '../../web/integration/harness.mjs'
import {
  ROOT, LocalProcess, runNativeSuite, stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera,
} from '../../web/integration/native-e2e.mjs'

const APP = process.env.MACOS_APP ?? join(ROOT, 'macos/build/Mumble Neo.app/Contents/MacOS/MumbleNeo')
const args = { ...parseArgs(), voices: ['alice', 'bob'] }

async function main() {
  if (process.env.MACOS_GATE !== '1') {
    console.log('SKIP: the macOS end-to-end suite runs only in the mumble-neo-mac VM (MACOS_GATE=1)')
    process.exit(2)
  }
  if (!existsSync(APP)) {
    console.error(`SKIP: ${APP} does not exist; run: make macos`)
    process.exit(2)
  }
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
    transport: () => new LocalProcess(APP),
    prefix: 'macos',
    name: 'mac',
    title: `macOS app e2e against ${h.url} (app: ${APP})`,
    steps: [stepQuic, stepChat, closeAlice, stepWhisper, stepRestart, stepRelay, stepIdentity, stepAvatars, stepVoiceControls, stepCamera],
    pass: 'the macOS app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, whispers, recovers from a server restart, and sends and watches cameras',
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
