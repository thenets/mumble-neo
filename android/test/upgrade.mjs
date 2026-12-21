/**
 * Run on a dedicated emulator whose user 0 already has the old debug app
 * installed and its previous WebView account registered on the fixture
 * server. Leave that account as the last server. The test installs over the
 * existing app, uses the visible recovery flow and then cold-joins again.
 *
 * ANDROID_SERIAL=emulator-5554 ANDROID_HOME=<sdk> \
 *   node android/test/upgrade.mjs <new-debug.apk> <legacy-address> <registered-id> <account-name> [old-key-fingerprint]
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AndroidEmulator } from './emulator.mjs'
import { sleep } from '../../web/integration/harness.mjs'

const PACKAGE = 'org.thenets.mumbleneo.debug'
const ACTIVITY = `${PACKAGE}/org.thenets.mumbleneo.MainActivity`
const [, , artifact, address, userId, name, previousFingerprint] = process.argv

const invariant = (truth, message) => {
  if (!truth) throw new Error(message)
}

const unescape = (value) => value.replace(/&(?:amp|quot|apos|lt|gt|#x[0-9a-f]+|#\d+);/gi, (entity) => {
  if (entity.startsWith('&#x')) return String.fromCodePoint(Number.parseInt(entity.slice(3, -1), 16))
  if (entity.startsWith('&#')) return String.fromCodePoint(Number.parseInt(entity.slice(2, -1), 10))
  return { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' }[entity] ?? entity
})

function findNode(xml, value) {
  const label = value.toLowerCase()
  for (const node of xml.matchAll(/<node\b[^>]*>/g)) {
    const attrs = Object.fromEntries([...node[0].matchAll(/([\w-]+)="([^"]*)"/g)]
      .map((attr) => [attr[1], unescape(attr[2])]))
    if (attrs.text?.toLowerCase() === label || attrs['content-desc']?.toLowerCase() === label || attrs['resource-id'] === value) return attrs
  }
  return null
}

async function eventually(check, timeout, error) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(300)
  }
  throw new Error(error)
}

function candidateVersion(path) {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
  invariant(sdk, 'Set ANDROID_HOME to the SDK that built the candidate.')
  const tools = join(sdk, 'build-tools')
  const aapt = readdirSync(tools)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((version) => join(tools, version, 'aapt'))
    .find(existsSync)
  invariant(aapt, 'No aapt executable in the Android SDK build-tools.')
  const badging = execFileSync(aapt, ['dump', 'badging', path], { encoding: 'utf8' })
  const [, pkg, version] = badging.match(/^package: name='([^']+)' versionCode='(\d+)'/m) ?? []
  invariant(pkg === PACKAGE && version, `Candidate APK must have the ${PACKAGE} application ID.`)
  return Number(version)
}

async function main() {
  const serial = process.env.ANDROID_SERIAL
  invariant(/^emulator-\d+$/.test(serial ?? ''), 'Set ANDROID_SERIAL to a dedicated upgrade emulator.')
  invariant(artifact && address && /^[1-9]\d*$/.test(userId ?? '') && name,
    'Usage: node android/test/upgrade.mjs <new-debug.apk> <legacy-address> <registered-id> <account-name> [old-key-fingerprint]')
  if (previousFingerprint) invariant(/^[a-f0-9]{64}$/i.test(previousFingerprint.replaceAll(':', '')),
    'The optional previous fingerprint must be a SHA-256 hex value.')
  const expectedFingerprint = previousFingerprint?.replaceAll(':', '').toLowerCase()
  const candidate = resolve(artifact)
  const version = candidateVersion(candidate)
  AndroidEmulator.devices = [serial]
  const device = new AndroidEmulator()
  const folder = device.dir
  const coldFolder = `files/neo-test/${randomUUID()}`
  const layout = `/data/local/tmp/neo-upgrade-${device.id}.xml`
  const directories = []

  async function start(directory) {
    directories.push(directory)
    await device.private(['mkdir', '-p', directory])
    await device.private(['touch', `${directory}/observe-only`, `${directory}/lines`])
    const result = await device.shell(['am', 'start', '-W', '--user', '0', '-a', 'android.intent.action.MAIN',
      '-n', ACTIVITY, '--es', 'NEO_TEST_RUN', directory.split('/').at(-1)])
    invariant(result.toString().includes('Status: ok'), 'Native candidate did not launch.')
  }

  async function dump() {
    const ok = await device.shell(['uiautomator', 'dump', layout]).then(() => true, () => false)
    return ok ? (await device.shell(['cat', layout]).catch(() => Buffer.alloc(0))).toString() : ''
  }

  async function tap(text, timeout = 30000, scroll = false) {
    let swipes = 0
    const node = await eventually(async () => {
      const xml = await dump()
      const found = findNode(xml, text)
      if (!found && scroll && swipes < 5) {
        const [, right, bottom] = xml.match(/bounds="\[0,0\]\[(\d+),(\d+)\]"/) ?? []
        if (right && bottom) {
          swipes++
          await device.shell(['input', 'swipe', String(Math.round(right * 0.48)), String(Math.round(bottom * 0.78)),
            String(Math.round(right * 0.48)), String(Math.round(bottom * 0.37)), '400'])
        }
      }
      return found
    }, timeout, `Could not find the visible "${text}" control.`)
    const bounds = [...node.bounds.matchAll(/\d+/g)].map((match) => Number(match[0]))
    invariant(bounds.length === 4 && node.enabled !== 'false', `Invalid bounds for "${text}".`)
    const [x1, y1, x2, y2] = bounds
    await device.shell(['input', 'tap', String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2))])
  }

  async function lines(directory) {
    return (await device.private(['cat', `${directory}/lines`])).toString().split('\n')
  }

  async function account(directory) {
    return eventually(async () => {
      const line = (await lines(directory)).find((value) => value.startsWith('neotest self '))
      if (!line) return null
      const event = Object.fromEntries(line.split(' ').slice(2).map((field) => field.split('=')))
      invariant(event.registered === '1', 'Native app joined as a guest instead of the recovered account.')
      invariant(event.user_id === userId, 'Native app joined with a different registered user ID.')
      invariant(event.name === name.replace(/\s/g, '_'), 'Native app joined with a different registered account name.')
      invariant(/^[a-f0-9]{64}$/.test(event.fingerprint ?? ''), 'Native account did not report a fingerprint.')
      return event
    }, 45000, 'Native app did not sync the recovered account.')
  }

  try {
    const foregroundUser = (await device.shell(['am', 'get-current-user'])).toString().trim()
    invariant(foregroundUser === '0', 'The dedicated emulator must be running in user 0.')
    const packages = await device.shell(['pm', 'list', 'packages', '--user', '0', PACKAGE])
    invariant(packages.toString().split(/\s+/).includes(`package:${PACKAGE}`), 'Install and prepare the old debug app first.')
    const packageInfo = await device.shell(['dumpsys', 'package', PACKAGE])
    const oldVersion = Number(packageInfo.toString().match(/\bversionCode=(\d+)/)?.[1] ?? 0)
    invariant(oldVersion > 0 && version > oldVersion, 'Candidate versionCode must increase over the installed build.')
    const installed = await device.adb(['install', '--user', '0', '-r', candidate])
    invariant(installed.toString().includes('Success'), 'The in-place APK install failed.')
    console.log(`Installed candidate version ${version} over ${oldVersion} in user 0.`)

    await start(folder)
    const firstForm = await eventually(async () => {
      const xml = await dump()
      return findNode(xml, 'Join a Server') ? xml : null
    }, 30000, 'The upgraded app did not open Join.')
    invariant(findNode(firstForm, address), 'Join did not prefill the previous server address.')
    invariant(!(await lines(folder)).some((line) => line.startsWith('neotest connected ')),
      'Upgrade unexpectedly joined before user confirmation.')

    await tap('Recover previous account', 30000, true)
    await tap('Continue')
    await eventually(async () => {
      const xml = await dump()
      return findNode(xml, `Link ${name} on ${address} to this installation? The native app will use a new device fingerprint.`)
    }, 45000, 'Recovery did not confirm the expected registered account.')
    await tap('Link account')
    const migrated = await account(folder)
    if (expectedFingerprint) invariant(migrated.fingerprint !== expectedFingerprint, 'The native install still uses the WebView fingerprint.')
    console.log('Recovered the expected registered account through the in-place upgrade.')

    await device.shell(['am', 'force-stop', '--user', '0', PACKAGE])
    await start(coldFolder)
    await tap('Join', 30000)
    const rejoined = await account(coldFolder)
    invariant(rejoined.fingerprint === migrated.fingerprint, 'The native fingerprint changed after process restart.')
    console.log('Cold joined the same account with the same native key and no link code.')
  } finally {
    await device.shell(['rm', '-f', layout]).catch(() => undefined)
    for (const directory of directories) {
      await device.private(['rm', '-f', `${directory}/observe-only`, `${directory}/lines`]).catch(() => undefined)
      await device.private(['rmdir', directory]).catch(() => undefined)
    }
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
