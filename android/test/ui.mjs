/**
 * Drive the installed debug app on an explicit portrait emulator.
 * ANDROID_SERIAL=emulator-5554 ANDROID_HOME=<sdk> node android/test/ui.mjs
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const PACKAGE = 'org.thenets.mumbleneo.debug'
const ACTIVITY = `${PACKAGE}/org.thenets.mumbleneo.MainActivity`
const serial = process.env.ANDROID_SERIAL
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
const adbPath = sdk ? join(sdk, 'platform-tools', 'adb') : 'adb'
const dumpPath = `/data/local/tmp/neo-ui-${randomUUID()}.xml`

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function adb(...args) {
  return execFileSync(adbPath, ['-s', serial, ...args], { encoding: 'utf8', timeout: 20_000 })
}

const shell = (...args) => adb('shell', ...args)
const back = () => shell('input', 'keyevent', 'KEYCODE_BACK')

const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }

function decode(value) {
  return value.replace(/&(amp|quot|apos|lt|gt|#x[0-9a-f]+|#\d+);/gi, (_, key) => {
    if (key.startsWith('#x')) return String.fromCodePoint(Number.parseInt(key.slice(2), 16))
    if (key.startsWith('#')) return String.fromCodePoint(Number.parseInt(key.slice(1), 10))
    return entities[key]
  })
}

function nodes(xml) {
  const result = []
  const stack = []
  for (const [tag] of xml.matchAll(/<\/?node\b[^>]*>/g)) {
    if (tag.startsWith('</')) {
      stack.pop()
      continue
    }
    const attrs = Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)]
      .map(([, name, value]) => [name, decode(value)]))
    const bounds = attrs.bounds?.match(/-?\d+/g)?.map(Number) ?? []
    const node = { attrs, bounds, parent: stack.at(-1) }
    if (attrs.package === PACKAGE && bounds.length === 4 && bounds[0] < bounds[2] && bounds[1] < bounds[3]) result.push(node)
    if (!tag.endsWith('/>')) stack.push(node)
  }
  return result
}

function label(value) {
  return ({ attrs }) => [attrs.text, attrs['content-desc'], attrs['resource-id']].includes(value)
}

const editor = ({ attrs }) => attrs.class === 'android.widget.EditText' && attrs.enabled === 'true'

function dump() {
  shell('rm', '-f', dumpPath)
  shell('uiautomator', 'dump', dumpPath)
  return nodes(shell('cat', dumpPath))
}

async function waitFor(description, predicate) {
  const end = Date.now() + 30_000
  let latest = []
  let failure = ''
  do {
    try {
      latest = dump()
      const match = predicate(latest)
      if (match) return match
    } catch (error) {
      failure = error.stderr?.trim() || error.message
    }
    await sleep(250)
  } while (Date.now() < end)
  const visible = [...new Set(latest.flatMap(({ attrs }) => [attrs.text, attrs['content-desc']]).filter(Boolean))]
  throw new Error(`Timed out waiting for ${description}. Visible app labels: ${visible.slice(0, 22).join(' | ') || '(none)'}.${failure ? ` Last dump error: ${failure}` : ''}`)
}

async function tap(description, predicate = label(description)) {
  const node = await waitFor(description, (visible) => visible.find(
    (candidate) => candidate.attrs.enabled !== 'false' && predicate(candidate),
  ))
  const [left, top, right, bottom] = node.bounds
  shell('input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2)))
  return node
}

const present = (value) => (visible) => visible.some(label(value))
const absent = (value) => (visible) => !present(value)(visible)
const every = (...predicates) => (visible) => predicates.every((predicate) => predicate(visible))

function clickableHeight(node) {
  let target = node
  while (target && target.attrs.clickable !== 'true') target = target.parent
  return target ? target.bounds[3] - target.bounds[1] : 0
}

function launch() {
  shell('am', 'force-stop', '--user', '0', PACKAGE)
  const result = shell('am', 'start', '-W', '--user', '0', '-a', 'android.intent.action.MAIN', '-n', ACTIVITY,
    '--es', 'neo.fake', 'join')
  check(result.includes('Status: ok'), 'The debug app did not start.')
}

async function main() {
  check(/^emulator-\d+$/.test(serial ?? ''), 'Set ANDROID_SERIAL to a dedicated, booted portrait emulator.')
  check(adb('emu', 'avd', 'name').includes('OK'), 'The selected device is not a running emulator.')
  check(shell('am', 'get-current-user').trim() === '0', 'The emulator must be running user 0.')
  check(shell('pm', 'list', 'packages', '--user', '0', PACKAGE).split(/\s+/).includes(`package:${PACKAGE}`),
    'Install the native debug APK in emulator user 0 first.')
  const imeSetting = shell('settings', '--user', '0', 'get', 'secure', 'show_ime_with_hard_keyboard').trim()

  try {
    shell('settings', '--user', '0', 'put', 'secure', 'show_ime_with_hard_keyboard', '1')
    launch()
    await waitFor('the prefilled Join form', every(present('Join a Server'), present('alex'), present('fake.neo.local:8443')))
    await tap('Advanced')
    await waitFor('the advanced Join field', present('Admin token or link code'))
    await tap('Advanced')
    await tap('Join')
    await waitFor('Home with the roster and the voice dock', every(present('Fake Neo'), present('Alice'), present('Disconnect')))
    console.log('Join and Home passed.')

    await tap('Settings', ({ attrs }) => attrs['content-desc'] === 'Settings')
    await tap('Voice')
    await waitFor('Voice settings with the dock', every(present('Auto-enhance input'), present('Mute'), present('Disconnect')))
    back()
    await waitFor('the Settings index', every(present('Profile'), present('Voice')))
    back()
    await waitFor('Home after backing out of Settings', every(present('Fake Neo'), present('Alice')))
    console.log('Settings and Back passed.')

    await tap('Chat', ({ attrs }) => /^Chat(?:,|$)/.test(attrs['content-desc'] ?? ''))
    await waitFor('the chat composer and full dock', every(
      (visible) => visible.some(editor), present('Disconnect'), present('Show audio details'),
    ))
    await tap('Show audio details')
    await waitFor('expanded audio details', present('All voice settings'))
    await tap('Hide audio details')
    await tap('the chat composer', editor)
    await waitFor('the focused composer with the compact voice dock', every(
      (visible) => visible.some((node) => editor(node) && node.attrs.focused === 'true'),
      present('Mute'), present('Deafen'), absent('Disconnect'), absent('Show audio details'),
    ))
    back()
    await waitFor('the full dock after Back closes the keyboard', every(
      (visible) => visible.some(editor), present('Disconnect'), present('Show audio details'),
    ))
    back()
    await waitFor('Home after backing out of Chat', every(present('Fake Neo'), present('Alice')))
    console.log('Chat, the dock, and keyboard Back passed.')

    await tap('Cameras', ({ attrs }) => attrs['content-desc'] === 'Cameras')
    await waitFor('Alice on the camera grid', every(present('Alice'), present('Turn camera on')))
    const tile = await tap('Alice')
    const gridHeight = clickableHeight(tile)
    check(gridHeight > 0, 'Alice’s camera tile has no accessible click target.')
    await waitFor('Alice’s enlarged camera', (visible) => visible.some(
      (node) => label('Alice')(node) && clickableHeight(node) > gridHeight,
    ))
    await tap('Alice')
    await waitFor('the camera grid after closing focus', (visible) => visible.some(
      (node) => label('Alice')(node) && clickableHeight(node) === gridHeight,
    ))
    await tap('Turn camera on')
    await waitFor('the local preview', every(present('You'), present('Turn camera off')))
    await tap('Turn camera off')
    await waitFor('the local preview to close', every(absent('You'), present('Turn camera on')))
    back()
    await waitFor('Home after backing out of Cameras', every(present('Fake Neo'), present('Alice')))
    console.log('Camera grid, enlargement, and local preview passed.')

    await tap('Disconnect')
    await waitFor('the disconnect confirmation', present('Disconnect from Fake Neo?'))
    await tap('Cancel')
    await waitFor('the call to remain open after cancelling', every(present('Fake Neo'), absent('Disconnect from Fake Neo?')))
    console.log('All Android UI checks passed.')
  } finally {
    try {
      if (imeSetting === '0' || imeSetting === '1') {
        shell('settings', '--user', '0', 'put', 'secure', 'show_ime_with_hard_keyboard', imeSetting)
      } else {
        shell('settings', '--user', '0', 'delete', 'secure', 'show_ime_with_hard_keyboard')
      }
    } finally {
      shell('rm', '-f', dumpPath)
      shell('am', 'force-stop', '--user', '0', PACKAGE)
    }
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
