// electron-builder afterPack hook: an ad-hoc signature for a macOS build made
// off a Mac.
//
// Apple silicon runs no unsigned code, and packaging changes Electron's
// bundle (Info.plist, the app, the icon), so the app needs signing again.
// On a Mac electron-builder does it itself (mac.identity "-"). Elsewhere it
// skips signing; this signs the bundle ad hoc with rcodesign
// (apple-codesign, https://github.com/indygreg/apple-platform-rs) when it is
// on PATH or in $RCODESIGN, before the zip is made. Without it the x64 app
// still runs; the arm64 one is refused by macOS ("is damaged").

const { execFileSync } = require('node:child_process')
const path = require('node:path')

function which(cmd) {
  try {
    return execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim() || null
  } catch {
    return null
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform === 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const rcodesign = process.env.RCODESIGN || which('rcodesign')
  if (!rcodesign) {
    console.log(`  • not signed: ${app} (no rcodesign on PATH or in RCODESIGN; an arm64 build will not launch)`)
    return
  }
  console.log(`  • ad-hoc signing with rcodesign  app=${app}`)
  try {
    // It narrates every file on stderr: only show that when it fails.
    execFileSync(rcodesign, ['sign', app], { stdio: 'pipe' })
  } catch (err) {
    process.stderr.write(String(err.stderr ?? ''))
    throw err
  }
}
