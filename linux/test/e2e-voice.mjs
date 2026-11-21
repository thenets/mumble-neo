/**
 * The native Linux app against a real server and real web clients: voice
 * both ways, end-to-end encrypted, on QUIC and on the relay, and recovery
 * after a server restart (windows/test/e2e-voice.mjs, for Linux).
 *
 * The server and the headless Chromium web clients run on the Mac host (as
 * every browser suite: web/integration/run.sh, bound to 0.0.0.0, with
 * E2E_HOST the Tart NAT's gateway, 192.168.64.1, which the VM reaches). The
 * app runs in the mumble-neo-linux VM, in neo's GNOME session
 * (linux/vm/run-session.sh), in its test mode, driven over TCP
 * (NEO_TEST_CONTROL): web/integration/native-e2e.mjs's LinuxVm transport.
 * Test mode keeps the app off the secret store and PulseAudio (a fresh
 * in-memory identity, Neo.Audio's virtual device: the 1100 Hz tone in, the
 * mix recorded to a WAV that the suite reads through "record-tail").
 *
 *   1. QUIC: the app and a web client hear each other, the server relayed
 *      only ciphertext, a screenshot.
 *   2. Chat: the channel, a mention, a direct message, unread counts and
 *      the badge (stepChat); 2b. the desktop's notifications (stepChatDesktop).
 *   3. Whisper, shout, a held target key, listening, local volume.
 *   4. Server restart while the app is in Side and self-muted: it
 *      reconnects, Restore puts it back in Side and muted, voice flows again.
 *   5. Relay forced on both sides.
 *   6. Avatars and comments. 7. Voice controls. Identity.
 *
 * LINUX_E2E_STEPS=quic,restart,relay runs a subset. LINUX_E2E_APP=flatpak|appimage
 * runs the installed Flatpak or the AppImage instead of the dev build (steps
 * quic, chat and restart unless LINUX_E2E_STEPS says otherwise; make
 * linux-e2e-package installs the package first). Every app instance must
 * quit cleanly ("quit", exit 0). Screenshots (the app's own window, drawn by
 * GTK in the VM, fetched by scp) go to .gate/logs/linux-e2e/.
 *
 * Usage: LINUX_GATE=1 make linux-e2e (builds the app in the VM in
 * ~/neo/$LINUX_E2E_LANE, holds linux/vm/lock.sh for the whole run).
 * LINUX_LANE names the VM folder, LINUX_APP the executable in the VM.
 */
import { Harness, parseArgs, serverCtl } from '../../web/integration/harness.mjs'
import {
  LinuxVm, LinuxVmHost, PLATFORM_CAPS, runNativeSuite, stepQuic, stepChat, stepChatDesktop, closeAlice, stepWhisper, stepRestart, stepRelay,
  stepIdentity, stepAvatars, stepVoiceControls, stepCamera,
} from '../../web/integration/native-e2e.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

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

const STEPS = ['quic', 'chat', 'chat-desktop', 'close-alice', 'whisper', 'restart', 'relay', 'avatars', 'identity', 'voice', 'camera']
/** The steps a package run takes (LINUX_E2E_APP=flatpak|appimage): it proves the sandboxed and bundled builds work. */
const PACKAGE_STEPS = ['quic', 'chat', 'restart']

async function main() {
  if (process.env.LINUX_GATE !== '1') {
    console.log('SKIP: the Linux end-to-end suite needs the mumble-neo-linux VM (LINUX_GATE=1)')
    process.exit(2)
  }
  let vm
  try {
    vm = new LinuxVmHost()
    await vm.sh('true', { timeout: 30000 })
  } catch (e) {
    console.log(`SKIP: the Linux VM does not answer (${e.message})`)
    process.exit(2)
  }
  if (!(await vm.present())) {
    console.error(vm.kind === 'dev'
      ? `SKIP: ${vm.app} does not exist in the VM; run: make linux-e2e (or make linux LINUX_LANE=${vm.lane})`
      : `SKIP: the ${vm.kind} (${vm.app}) is not installed in the VM; run: make linux-e2e-package LINUX_E2E_APP=${vm.kind}`)
    process.exit(2)
  }
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: e2e-voice needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const names = (process.env.LINUX_E2E_STEPS?.split(',').map((s) => s.trim()).filter(Boolean)) ?? (vm.kind === 'dev' ? STEPS : PACKAGE_STEPS)
  const unknown = names.filter((n) => !ALL[n])
  if (unknown.length) throw new Error(`unknown LINUX_E2E_STEPS: ${unknown.join(', ')} (have ${Object.keys(ALL).join(', ')})`)
  await vm.reset()
  // Nothing of this run stays up in the VM, however it ends.
  const stopLeftovers = () => vm.stopAll().catch(() => undefined)
  try {
    await runNativeSuite({
      h,
      args,
      ctl,
      transport: () => new LinuxVm(vm),
      // Each package's screenshots in a folder of its own (.gate/logs/linux-flatpak-e2e, …).
      prefix: vm.kind === 'dev' ? 'linux' : `linux-${vm.kind}`,
      caps: PLATFORM_CAPS.linux,
      name: 'lin',
      title: `Linux app e2e against ${h.url} (${vm.kind} app in the VM at ${vm.ip}: ${vm.app}; steps ${names.join(', ')})`,
      steps: names.map((n) => ALL[n]),
      pass: vm.kind === 'dev'
        ? 'the Linux app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, and recovers from a server restart'
        : `the Linux app as ${vm.kind === 'flatpak' ? 'a Flatpak' : 'an AppImage'} passes steps ${names.join(', ')}`,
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
