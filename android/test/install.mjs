import { execFileSync } from 'node:child_process'

const serials = (process.env.ANDROID_SERIALS ?? '').split(',').map((s) => s.trim())
if (serials.length !== 2 || new Set(serials).size !== 2 || !serials.every((s) => /^emulator-\d+$/.test(s))) {
  throw new Error('ANDROID_SERIALS must name two different dedicated emulators.')
}
for (const serial of serials) {
  execFileSync('adb', ['-s', serial, 'install', '--user', '0', '-r', process.argv[2]], { stdio: 'inherit' })
}
