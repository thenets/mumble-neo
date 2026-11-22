/**
 * The native Windows app against a real server and real web clients: voice
 * both ways, end-to-end encrypted, on QUIC and on the relay, and recovery
 * after a server restart.
 *
 * The server and the headless Chromium web clients run on the Mac host (as
 * every browser suite: web/integration/run.sh, bound to 0.0.0.0, with
 * E2E_HOST the UTM shared network's gateway, 192.168.64.1, which the VM
 * reaches). The app runs in the mumble-neo-win VM, in neo's desktop session
 * (windows/vm/run-interactive.ps1), in its test mode, driven over TCP
 * (NEO_TEST_CONTROL): web/integration/native-e2e.mjs's RemoteTcp transport.
 * Test mode keeps the app off the Credential Manager and the audio devices
 * (a fresh in-memory identity, Neo.Audio's virtual device: the 1100 Hz tone
 * in, the mix recorded to a WAV that the suite reads through "record-tail").
 *
 *   1. QUIC: the app and a web client hear each other (tap.mjs on the web
 *      side, Goertzel on the app's recording), the server relayed only
 *      ciphertext, a screenshot.
 *   2. Chat: the channel, a mention, a direct message, unread counts and
 *      the badge (stepChat); 2b. real toasts, the taskbar badge, a desktop
 *      screenshot and a click on a toast (stepChatDesktop, Windows only).
 *   3. (Phase 3, whisper and targets) hook: stepWhisper.
 *   4. Server restart while the app is in Side and self-muted: it
 *      reconnects, Restore puts it back in Side and muted, voice flows again.
 *   5. Relay forced on both sides: the same hearing and ciphertext checks.
 *   6. (Phase 3, avatars) hook: stepAvatars. 7. (Phase 3, voice controls)
 *      hook: stepVoiceControls. Identity (Phase 3) hook: stepIdentity.
 *   8. Camera video: the app's synthetic camera to a web client and
 *      a second app (dark), the web client's camera to the app (stepCamera).
 *
 * A Phase 3 lane turns its step on by adding it to STEPS below (or for a
 * try, WINDOWS_E2E_STEPS=quic,chat,restart,relay).
 *
 * Every app instance must quit cleanly ("quit", exit 0). Screenshots (the
 * app's own window, PrintWindow in the VM, fetched by scp) go to
 * .gate/logs/windows-e2e/.
 *
 * Usage: WINDOWS_GATE=1 make windows-e2e (builds the app in the VM in
 * C:\neo\$WINDOWS_E2E_LANE, holds windows/vm/lock.sh for the whole run).
 * WINDOWS_LANE names the VM folder, WINDOWS_APP the exe in the VM.
 */
import { Harness, parseArgs, serverCtl } from '../../web/integration/harness.mjs'
import {
  RemoteTcp, WindowsVm, runNativeSuite, stepQuic, stepChat, stepChatDesktop, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera,
} from '../../web/integration/native-e2e.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

/** Every step by name; the Phase 3 lanes' are hooks until their app side lands. */
const ALL = {
  quic: stepQuic,
  chat: stepChat,
  'chat-desktop': stepChatDesktop,
  'close-alice': closeAlice,
  whisper: stepWhisper,
  restart: stepRestart,
  relay: stepRelay,
  identity: stepIdentity,
  avatars: stepAvatars,
  voice: stepVoiceControls,
  camera: stepCamera,
}

/** The steps that run (Phase 3 adds chat after quic, whisper before restart, avatars and voice at the end). */
const STEPS = ['quic', 'chat', 'chat-desktop', 'close-alice', 'whisper', 'restart', 'relay', 'avatars', 'identity', 'voice', 'camera']

async function main() {
  if (process.env.WINDOWS_GATE !== '1') {
    console.log('SKIP: the Windows end-to-end suite needs the mumble-neo-win VM (WINDOWS_GATE=1)')
    process.exit(2)
  }
  let vm
  try {
    vm = new WindowsVm()
    await vm.ps('exit 0', { timeout: 30000 })
  } catch (e) {
    console.log(`SKIP: the Windows VM does not answer (${e.message})`)
    process.exit(2)
  }
  const exists = await vm.ps(`if (Test-Path '${vm.app}') { 'yes' } else { 'no' }`)
  if (!exists.includes('yes')) {
    console.error(`SKIP: ${vm.app} does not exist in the VM; run: make windows WINDOWS_LANE=${vm.lane}`)
    process.exit(2)
  }
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: e2e-voice needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const names = (process.env.WINDOWS_E2E_STEPS?.split(',').map((s) => s.trim()).filter(Boolean)) ?? STEPS
  const unknown = names.filter((n) => !ALL[n])
  if (unknown.length) throw new Error(`unknown WINDOWS_E2E_STEPS: ${unknown.join(', ')} (have ${Object.keys(ALL).join(', ')})`)
  await vm.reset()
  // Nothing of this run stays up in the VM, however it ends.
  const stopLeftovers = () =>
    vm.ps(`Get-Process MumbleNeo -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${vm.app.replace(/'/g, "''")}' } | Stop-Process -Force; exit 0`).catch(() => undefined)
  try {
    await runNativeSuite({
      h,
      args,
      ctl,
      transport: () => new RemoteTcp(vm),
      prefix: 'windows',
      name: 'win',
      title: `Windows app e2e against ${h.url} (app in the VM at ${vm.ip}: ${vm.app}; steps ${names.join(', ')})`,
      steps: names.map((n) => ALL[n]),
      pass: 'the Windows app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, and recovers from a server restart',
      after: stopLeftovers,
    })
  } catch (e) {
    await stopLeftovers()
    throw e
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
