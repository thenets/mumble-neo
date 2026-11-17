/**
 * A stress check for the Linux app's popovers (the gate's SIGABRT in step 3b:
 * GLib's invalid_closure_notify after the local volume popover closed, with
 * a Gtk-CRITICAL from gtk_widget_is_ancestor): the app joins with a web
 * client, then opens and closes the volume popover on the web user's row (in
 * the sidebar and the inspector) and a context menu many times, a shot with
 * each open one, while LINUX_E2E_ENV can put the GC under pressure. Passes
 * when the app is still alive and quits cleanly.
 *
 * LINUX_GATE=1 make linux-e2e LINUX_E2E_STEPS=… does not run it; it runs as
 *   E2E_TARGET=../../linux/test/stress-popovers.mjs ./web/integration/run.sh
 * with LINUX_LANE and E2E_HOST as make linux-e2e sets them (STRESS_ROUNDS, default 30).
 */
import { Harness, parseArgs, sleep } from '../../web/integration/harness.mjs'
import { LinuxVm, LinuxVmHost, NativeApp, NO_DENOISE } from '../../web/integration/native-e2e.mjs'
import { join } from 'node:path'
import { ROOT } from '../../web/integration/native-e2e.mjs'

const args = { ...parseArgs(), voices: ['alice'] }

async function main() {
  const vm = new LinuxVmHost()
  await vm.reset()
  const h = new Harness(args)
  await h.requireServer()
  const alice = await h.join({ name: 'alicestress', voice: 'alice', beforeGoto: NO_DENOISE })
  const shots = join(ROOT, '.gate/logs/linux-stress')
  const app = new NativeApp({ name: 'linstress', address: new URL(h.url).host, label: 'stress', shots }, new LinuxVm(vm))
  const conn = await app.waitFor('connected', () => true, 60000)
  h.check('the app connects', !!conn)
  await app.waitFor('user', (e) => e.name === alice.name, 15000)
  const rounds = Number(process.env.STRESS_ROUNDS ?? 30)
  let alive = true
  for (let i = 0; i < rounds && alive; i++) {
    for (const place of ['sidebar', 'inspector']) {
      app.send(`volume-popover ${alice.name} ${place}`)
      await app.next('volume-popover', () => true, 5000)
      await sleep(150)
      app.send(`shot ${vm.runDir}/shots/stress.png`)
      await app.next('shot', () => true, 5000)
      app.send('volume-popover off')
      await app.next('volume-popover', (e) => e.session === '-', 5000)
      await sleep(50)
    }
    app.send(`menu user ${alice.name}`)
    await app.next('menu', () => true, 5000)
    app.send(`menushot ${vm.runDir}/shots/stress-menu.png`)
    await app.next('shot', () => true, 5000)
    app.send('menu off')
    await app.next('menu', (e) => e.kind === 'off', 5000)
    if (app.exit) alive = false
    if (i % 10 === 9) console.log(`   round ${i + 1}`)
  }
  h.check(`the app survives ${rounds} rounds of popovers and menus`, alive && !app.exit, app.exit ? `exit ${app.exit.code ?? app.exit.signal}: ${app.stderr.slice(-4).join(' | ')}` : '')
  const q = await app.quit()
  h.check('the app quits cleanly', q.code === 0, `exit ${q.code ?? q.signal}: ${app.stderr.filter((l) => /CRITICAL|ERROR|Bail/.test(l)).slice(-4).join(' | ')}`)
  await alice.close()
  await vm.stopAll()
  await h.finish('popovers open and close without crashing the app')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
