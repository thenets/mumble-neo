#!/usr/bin/env node
// Which checks cover a change: maps the files that differ from BASE (and the
// working tree) to the make targets of the full gate that exercise them, says
// why, and runs them (or, with --dry-run / --list, only prints them).
//
//   node scripts/affected.mjs [--base REF] [--dry-run | --list | --prereqs]
//   make test-changed [BASE=origin/main] [DRY_RUN=1]
//
// The full gate is GATE below. The selection is built from:
//
//   - the import graph of each browser page (web/index.html with and without
//     the real engine, web/vista-lab.html, web/dialogs-lab.html) and of each
//     suite's own driver script (a static walk: import / export from,
//     import(), new URL(..., import.meta.url), import.meta.glob, CSS @import
//     and url(), <script src>), so a file no page or driver reaches selects
//     no browser suite;
//   - `go list -deps -test` for the Go side: the integration suite runs when
//     a changed package is in its test binary, the browser suites when one is
//     in cmd/mumble-neo;
//   - a hand map (UI_AREAS, SERVER_AREAS) that narrows a file inside the app
//     to the suites that exercise its feature; and
//   - fail-safe rules: build and harness files select the full gate, and so
//     does any file no rule claims, and so does a Makefile that runs a suite
//     (E2E_ALL, or `LAB_URL=… node <script>`) the tables below do not name.
//
// Options:
//   --base REF     compare with the merge base of REF and HEAD (default
//                  $BASE, else origin/main); the working tree (staged,
//                  unstaged, untracked) is always included
//   --commit SHA   only the files SHA changed (SHA^1..SHA), ignoring the
//                  working tree; for checking the selection against history
//   --files a b …  exactly these paths (repo-relative), nothing from git
//   --dry-run      print the selection and why, run nothing
//   --list         print only the selected targets, one per line (stdout),
//                  for a parallel runner; the reasons go to stderr
//   --prereqs      print only the build steps the selection needs first
//                  (`server` when a suite runs against server/bin/mumble-neo)
//   --json         the whole selection as JSON (targets, reasons, files)
//   --full         select the full gate whatever changed
//   --graph NAME   print the files a page reaches (app = web/index.html on
//                  the fake engine, app-real, vista-lab, dialogs-lab) or a
//                  suite's driver reaches (its make target), and exit
//   -k, --keep-going  run every target even after one fails (default: stop)
//
// Exit status: the first failing target's, else 0. With nothing selected it
// says so and exits 0.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')
const exists = (p) => {
  try {
    return fs.statSync(path.join(ROOT, p)).isFile()
  } catch {
    return false
  }
}

// --- the gate -------------------------------------------------------------------
//
// Every target here is a `make` target. `go-test` + `web-test` are `make test`
// split in two. The real-server suites are the members of the Makefile's
// E2E_ALL under their own make targets (test-settings is also in E2E_ALL, so
// the gate runs it twice; the selection runs it once).

const LABS = {
  'vista-lab': { page: 'web/vista-lab.html', driver: 'web/src/vista/lab/check.mjs' },
  'dialogs-lab': { page: 'web/dialogs-lab.html', driver: 'web/src/components/dialogs/lab/check.mjs' },
}
// Against the fake engine on Vite (web/index.html without engine/client.ts).
const FAKE = {
  'screenshare-ui': 'web/screenshare-ui-test.mjs',
  'camera-ui': 'web/camera-ui-test.mjs',
  'photo-viewer': 'web/photo-viewer-test.mjs',
  'avatar-ui': 'web/avatar-ui-test.mjs',
  'theme-ui': 'web/theme-test.mjs',
  'classic-ui': 'web/classic-ui-test.mjs',
  'transfers-ui': 'web/transfers-test.mjs',
  'status-ui': 'web/status-ui-test.mjs',
}
// Against server/bin/mumble-neo through web/integration/run.sh (E2E_ALL).
const REAL = {
  'e2e': 'web/e2e.mjs',
  'e2e-real': 'web/integration/voice-e2e.mjs',
  'e2e-default': 'web/integration/default-voice-e2e.mjs',
  'e2e-devices': 'web/integration/devices-e2e.mjs',
  'e2e-reconnect': 'web/integration/reconnect-e2e.mjs',
  'e2e-admin': 'web/integration/admin-e2e.mjs',
  'e2e-admin-settings': 'web/integration/admin-settings-e2e.mjs',
  'e2e-server-status': 'web/integration/server-status-e2e.mjs',
  'e2e-cert': 'web/integration/cert-e2e.mjs',
  'test-join': 'web/join-test.mjs',
  'test-settings': 'web/settings-test.mjs',
  'test-status': 'web/status-test.mjs',
  'test-unsupported': 'web/unsupported-test.mjs',
  'e2e-avatar': 'web/integration/avatar-e2e.mjs',
  'e2e-screenshare': 'web/integration/screenshare-e2e.mjs',
  'e2e-camera': 'web/integration/camera-e2e.mjs',
  'e2e-relay': 'web/integration/relay-e2e.mjs',
  'e2e-update': 'web/integration/update-e2e.mjs',
  'e2e-e2ee': 'web/integration/e2ee-e2e.mjs',
  'e2e-harness': 'web/integration/harness-e2e.mjs',
  'e2e-transfers': 'web/integration/transfers-e2e.mjs',
  // Not in E2E_ALL either: its make target builds server/bin/netimpair first.
  'e2e-screenshare-net': 'web/integration/screenshare-net-e2e.mjs',
}
// The Tauri desktop app (desktop-tauri/, cargo): its make target runs cargo
// test and then its smoke suite, the real app against server/bin/mumble-neo
// through run.sh, and skips itself without Rust. Its own files select it, and
// so does the web client's side of its bridge and the logo its picker copies
// from design/icons/app-icons/.
const DESKTOP = { 'desktop-tauri-test': 'desktop-tauri/test/smoke.mjs' }
// The shared app art (design/icons/, committed): app-icons/ holds the Tauri
// picker's logo and the icons the Windows and Linux apps build in. art.mjs is
// the drawing itself: a web unit test (web/src/vista/logo.test.ts) compares the
// web client's logo with it, through a computed import the graph cannot see.
// The rest (icon.svg, icon.png for the Linux packages, the generator) no suite reads.
const APP_ICONS = /^design\/icons\/app-icons\//
const APP_ART = /^design\/icons\/art\.mjs$/
const ANDROID = ['android-test', 'android-e2e']
// The native macOS app (macos/, SwiftPM): gate suites, not make targets of the
// same name. macos-unit is `make macos-test` (which builds libneo, the Rust
// client core in core/) plus `make proto-swift-check`; macos-e2e is the VM
// suite. Both skip themselves off a Mac with Xcode (macos/scripts/toolchain.sh),
// and macos-e2e outside the VM. macos/, the Rust crates libneo is built from,
// and the VP9 shim in dotnet/scripts/ (NEO_VPX) select them.
const MACOS = ['macos-unit', 'macos-e2e']
// The iPhone app (ios/, an xcodegen project over the same SwiftPM package):
// ios-unit is `make ios-test`, the package's platform-neutral tests on the
// iOS simulator (which builds the iOS slices of libneo and NeoVpx); it skips
// itself off a Mac with Xcode's iOS platform and xcodegen
// (ios/scripts/toolchain.sh). ios-e2e is the simulator suite (make ios-e2e,
// ios/test/e2e-voice.mjs: the app on two simulators against a real server
// and web clients), skipped on the same terms. ios/ selects them alone; the
// package files they share with the macOS app (SHARED_PACKAGE, NeoTestMode
// included) and every input of libneo and NeoVpx select them with MACOS.
const RUST_CORE = ['rust-core', 'rust-interop']
const WATCH = ['watch-unit', 'watch-e2e']
const IOS = ['ios-unit', 'ios-e2e']
const SHARED_PACKAGE = /^macos\/(Sources\/(?!NeoApp\/)|Tests\/|Package\.(swift|resolved)$|\.swiftpm\/|scripts\/(libneo-rs|vpx)\.sh$)/
const LIBNEO_CMD = /^server\/cmd\/libneo\//
// The .NET native clients: gate suites too. dotnet-unit is `make dotnet-test`
// (the shared projects in dotnet/: libneo and opus cross-built with zig, the
// host libraries, dotnet test of the portable projects; windows-unit before
// the move); windows-e2e is the Windows VM suite. dotnet-unit skips itself
// without dotnet 9, zig, Rust and Go (dotnet/scripts/toolchain.sh), windows-e2e
// without WINDOWS_GATE=1 and the VM. linux-unit is `make linux-test` (the
// Linux app's tests in the mumble-neo-linux VM) and linux-e2e the Linux VM
// suite, both skipped without LINUX_GATE=1 and the VM. dotnet/, libneo's Rust
// crates and C header, proto/libneo (Neo.Proto) and the vendored libopus
// select them all (DOTNET_ALL); windows/ selects the Windows ones
// (WINDOWS_ALL), linux/ both Linux ones, linux/vm/ and linux/test/ linux-e2e.
const DOTNET = ['dotnet-unit']
const WINDOWS = ['windows-e2e']
const LINUX = ['linux-unit', 'linux-e2e']
const WINDOWS_ALL = [...DOTNET, ...WINDOWS]
const DOTNET_ALL = [...DOTNET, ...WINDOWS, ...LINUX]
const COPUS = /^macos\/Sources\/COpus\//
// The VP9 shim and libvpx pin in dotnet/scripts/, which macos/scripts/vpx.sh
// also builds into the macOS app (NeoVpx.xcframework).
const NEO_VPX = /^dotnet\/scripts\/(neo_vpx(_test)?\.[ch]|vpx-source\.sh)$/
// The VM suites' scripts: their import graphs (web/integration/native-e2e.mjs,
// harness.mjs, tap.mjs, e2ee-checks.mjs) select them like a browser suite's.
const NATIVE_E2E = { 'android-e2e': 'android/test/e2e-voice.mjs', 'macos-e2e': 'macos/test/e2e-voice.mjs', 'ios-e2e': 'ios/test/e2e-voice.mjs', 'windows-e2e': 'windows/test/e2e-voice.mjs', 'linux-e2e': 'linux/test/e2e-voice.mjs' }
// In the order they run: the cheap ones first, to fail fast.
// public-guard (scripts/public-guard.sh tree and its self-test, seconds) runs
// for every change: any file can carry a private name. notices-check (make
// notices-check, seconds) runs when an input of the third-party notices
// changes (NOTICES_INPUTS, a Go file in the server binary, GLOBAL).
const GATE = ['public-guard', 'notices-check', 'proto-check', 'go-test', 'web-test', ...ANDROID, ...MACOS.slice(0, 1), ...IOS.slice(0, 1), ...DOTNET, ...LINUX.slice(0, 1), ...Object.keys(LABS), ...Object.keys(FAKE), 'integration', 'go-integration', ...Object.keys(REAL), ...Object.keys(DESKTOP), ...MACOS.slice(1), ...IOS.slice(1), ...WATCH, ...RUST_CORE, ...WINDOWS, ...LINUX.slice(1)]
const ALL_FAKE = Object.keys(FAKE)
const ALL_REAL = Object.keys(REAL)
const ALL_APP = [...ALL_FAKE, ...ALL_REAL]

// --- hand maps --------------------------------------------------------------------
//
// UI_AREAS narrows a web/src file that the app (web/index.html) reaches. The
// first matching rule wins; a file in the app that no rule matches selects
// every suite that loads the app (ALL_APP). The two labs are never listed
// here: they are selected by their own import graphs.
//
// A rule names the suites that drive that area of the UI. Its suites must
// include at least one that renders the file, so a crash on render is caught.

const VOICE = ['e2e', 'e2e-real', 'e2e-default', 'e2e-e2ee', 'e2e-reconnect', 'e2e-relay']
const ADMIN = ['e2e-admin', 'e2e-admin-settings']

const UI_AREAS = [
  // A stylesheet cannot change what the engine or the server does, so only the
  // suites that look at the page (layout, contrast, sizes, overflow) take it.
  // test-settings measures the responsive tiers and touch targets of the
  // whole window; test-join is the join form's own.
  { re: /^web\/src\/components\/join\.css$/, suites: [...ALL_FAKE, 'test-join', 'test-settings'], why: 'join form stylesheet' },
  { re: /^web\/src\/components\/settings\.css$/, suites: [...ALL_FAKE, 'test-settings', 'e2e-admin-settings'], why: 'settings stylesheet' },
  { re: /^web\/src\/components\/admin\/admin\.css$/, suites: ['e2e-admin-settings', 'test-settings', 'theme-ui'], why: 'administration stylesheet' },
  { re: /^web\/src\/components\/photo\/photo\.css$/, suites: ['photo-viewer', 'theme-ui'], why: 'photo viewer stylesheet' },
  { re: /^web\/src\/components\/dialogs\/serverStatus\.css$/, suites: ['status-ui'], why: 'server status window stylesheet' },
  { re: /^web\/src\/.*\.css$/, suites: [...ALL_FAKE, 'test-settings'], why: 'app stylesheet: the suites that look at the page' },

  // Icon modules are SVG markup and nothing else: like a stylesheet.
  { re: /^web\/src\/(vista\/icons|components\/(icons|convIcons|settingsIcons))\.tsx$/, suites: [...ALL_FAKE, 'test-settings'], why: 'icons (SVG only): the suites that look at the page' },
  // Instantiated only with ?fake: the real-server suites load it and never run it.
  { re: /^web\/src\/contracts\/fake(Engine|ServerStatus)\.ts$/, suites: ALL_FAKE, why: 'the fake engine' },

  // Feature areas.
  { re: /^web\/src\/components\/photo\//, suites: ['photo-viewer', 'theme-ui'], why: 'photo viewer' },
  { re: /^web\/src\/components\/dialogs\/(ServerStatusDialog|Sparkline)\.tsx$|^web\/src\/components\/dialogs\/serverStatusModel\.ts$/, suites: ['status-ui', 'e2e-server-status'], why: 'server status window' },
  { re: /^web\/src\/state\/photo\.ts$/, suites: ['photo-viewer', 'theme-ui'], why: 'photo viewer state' },
  { re: /^web\/src\/components\/admin\//, suites: [...ADMIN, 'e2e-avatar', 'test-settings', 'theme-ui'], why: 'Settings > Administration' },
  { re: /^web\/src\/components\/(dialogs\/(AvatarUploaderDialog\.tsx|avatarImage\.ts|avatarUpload\.ts)|Avatar\.tsx|avatar\.ts)$/, suites: ['avatar-ui', 'e2e-avatar', 'screenshare-ui', 'classic-ui', 'transfers-ui', 'e2e-transfers'], why: 'avatars' },
  { re: /^web\/src\/components\/dialogs\/(AttachDialog\.tsx|attachModel\.ts|chatImage\.ts|chatImageFit\.ts)$/, suites: ['screenshare-ui', 'photo-viewer', 'transfers-ui', 'e2e-transfers', 'e2e'], why: 'chat attachments' },
  { re: /^web\/src\/components\/(ChatPanel|FileDrop)\.tsx$/, suites: ['screenshare-ui', 'photo-viewer', 'transfers-ui', 'e2e-transfers', 'e2e', 'e2e-relay', 'theme-ui'], why: 'chat panel' },
  { re: /^web\/src\/components\/(ChatTransfers\.tsx|transferModel\.ts)$|^web\/src\/state\/transfers\.ts$/, suites: ['transfers-ui', 'e2e-transfers', 'theme-ui'], why: 'chat picture transfers' },
  // Device choice: the footer's device menus and the device helpers (Settings'
  // pickers, the camera menu and the engine use them too). e2e-devices switches
  // them mid-call; the engine side (engine/client.ts, audio/graph.ts) is
  // engine-only and selects every real-server suite, this one included.
  { re: /^web\/src\/components\/DeviceMenu\.tsx$|^web\/src\/audio\/devices\.ts$/, suites: ['e2e-devices', ...VOICE, 'test-settings', 'camera-ui', 'e2e-camera', 'theme-ui'], why: 'audio device choice' },
  { re: /^web\/src\/components\/MicBar\.tsx$|^web\/src\/audio\/micModel\.ts$/, suites: ['transfers-ui', 'e2e-transfers', 'theme-ui'], why: 'microphone bar' },
  { re: /^web\/src\/components\/dialogs\/(AclEditorDialog|BanListDialog|ChannelEditDialog|RegisteredUsersDialog)\.tsx$/, suites: [...ADMIN, 'e2e-screenshare', 'e2e-e2ee'], why: 'admin dialogs (channels, ACL, bans, users)' },
  { re: /^web\/src\/components\/dialogs\/(aclOps|channelOps|registryOps|banModel)\.ts$/, suites: [...ADMIN, 'e2e-screenshare', 'e2e-e2ee'], why: 'admin requests' },
  { re: /^web\/src\/components\/(ScreenViewer|ShareBadge)\.tsx$|^web\/src\/state\/share\.ts$/, suites: ['screenshare-ui', 'e2e-screenshare', 'e2e-screenshare-net'], why: 'screen sharing UI' },
  // Camera video: the button and menu, the grid, the badges, their state, and
  // the send/watch policy the state reaches (video/cameraPlan.ts; the rest of
  // video/camera* is engine-only, below in webFile).
  { re: /^web\/src\/components\/(Camera\.tsx|cameraLabels\.ts)$|^web\/src\/state\/camera\.ts$|^web\/src\/video\/camera[^/]*\.ts$/, suites: ['camera-ui', 'e2e-camera'], why: 'camera UI' },
  { re: /^web\/src\/components\/(Classic|EncryptionDetails)\.tsx$/, suites: ['classic-ui', 'e2e-e2ee', 'theme-ui'], why: 'classic badge, encryption details' },
  { re: /^web\/src\/components\/(UpdateNotice\.tsx)$|^web\/src\/update\//, suites: ['e2e-update', 'test-join'], why: 'self-update' },
  { re: /^web\/src\/components\/UnsupportedScreen\.tsx$|^web\/src\/compat\//, suites: ['test-unsupported', 'test-join'], why: 'unsupported-browser screen' },
  { re: /^web\/src\/components\/ConnectionBanner\.tsx$/, suites: ['e2e-reconnect', 'test-status', 'e2e-relay'], why: 'connection banner' },
  { re: /^web\/src\/components\/(SettingsPage|settingsLayout|settingsIcons)\.tsx$/, suites: ['test-settings', ...ADMIN, 'e2e-avatar', 'theme-ui', 'avatar-ui', 'screenshare-ui', 'camera-ui'], why: 'Settings page' },
  // The web side of the desktop bridge (window.neoDesktop): theme-ui drives
  // it against a stub bridge, desktop-tauri-test against the real app.
  { re: /^web\/src\/desktop\//, suites: ['theme-ui', 'desktop-tauri-test'], why: 'desktop bridge (web side)' },
  { re: /^web\/src\/settings\/theme\.ts$/, suites: ['theme-ui', 'test-settings', 'vista-lab', 'dialogs-lab'], why: 'theme' },
]

// SERVER_AREAS narrows a Go package (or file) inside cmd/mumble-neo's build to
// the real-server suites that exercise it. Unlisted packages in the binary
// select all of them.
const SERVER_AREAS = [
  // The offline `mumble-neo admin` subcommand: no suite runs it.
  { re: /^server\/cmd\/mumble-neo\/admin\.go$/, suites: [], why: 'offline admin subcommand (go-test covers it)' },
  // The classic Mumble gateway only runs with -mumble-classic, which no
  // browser suite passes (make e2e-mumble drives it; outside the gate).
  { re: /^server\/internal\/(mumble|opusnorm)\//, suites: [], why: 'classic Mumble gateway (off unless -mumble-classic)' },
  // Its wiring: newClassicGateway, and the in-process pipe sessions only the
  // gateway opens (transport.NewPipe).
  { re: /^server\/internal\/(app\/classic|transport\/pipe)\.go$/, suites: [], why: 'classic Mumble gateway wiring (off unless -mumble-classic)' },
  // The status window's collector and its request: read-only for the rest.
  { re: /^server\/internal\/monitor\/|^server\/internal\/state\/handle_status\.go$|^server\/internal\/session\/count\.go$/, suites: ['e2e-server-status'], why: 'server status (admin)' },
  // Cameras only: their requests and subscriptions.
  { re: /^server\/internal\/state\/handle_camera\.go$/, suites: ['e2e-camera'], why: 'camera requests (CameraStart, CameraWatch)' },
  { re: /^server\/internal\/(video|vp9)\//, suites: ['e2e-screenshare', 'e2e-screenshare-net', 'e2e-camera'], why: 'video relay (screen shares and cameras)' },
]

// Server code outside the binary that a browser suite runs anyway: the
// netimpair proxy (make netimpair) e2e-screenshare-net puts in front of
// every viewer.
const SERVER_TOOLS = [{ re: /^server\/(internal\/netimpair|cmd\/netimpair)\//, suites: ['e2e-screenshare-net'], why: 'the netimpair proxy e2e-screenshare-net runs' }]

// --- file classes -----------------------------------------------------------------

// Change any of these and nothing narrower can be trusted: the full gate.
const GLOBAL = [
  /^Makefile$/,
  /^web\/integration\/run\.sh$/,
  /^web\/integration\/harness\.mjs$/,
  /^web\/package(-lock)?\.json$/,
  /^web\/(vite|vitest)\.config\.ts$/,
  /^web\/tsconfig[^/]*\.json$/,
  /^web\/build\/(uiBuild|notices)\.ts$|^web\/build\/node-fs\.d\.ts$/,
  /^server\/go\.(mod|sum)$/,
]

// What scripts/notices.mjs reads besides the lockfile and go.mod (GLOBAL
// already): its manifest and texts, itself, the project licence, and the
// vendored components and their licence files. Additive: the file's own rule
// still applies.
const NOTICES_INPUTS = /^((desktop-tauri|core)\/.*Cargo\.(lock|toml)|macos\/Package\.resolved)$|^dotnet\/scripts\/notices|^licenses\/|^scripts\/(notices\.mjs|rust-notices\.py)$|^LICENSE$|^web\/vendor\/|^proto\/mumble\/|^server\/internal\/opusnorm\/libopus\/|^macos\/Sources\/COpus\/(COPYING|VERSION)$|^dotnet\/scripts\/vpx-source\.sh$/

// Nothing in the gate reads these.
const INERT = [
  { re: /\.md$/, why: 'documentation' },
  { re: /^docs\//, why: 'documentation' },
  { re: /^design\//, why: 'design mocks and prototypes, the app art no suite reads' },
  { re: /^LICENSE$/, why: 'licence' },
  { re: /^licenses\/|^scripts\/(notices\.mjs|rust-notices\.py)$/, why: 'third-party notices (notices-check covers them)' },
  { re: /^dist\.toml$/, why: 'release configuration: only `dist publish` reads it' },
  { re: /^\.gitignore$|\/\.gitignore$|\.gitkeep$/, why: 'git bookkeeping' },
  { re: /^\.claude\//, why: 'agent settings' },
  { re: /^scripts\/affected\.mjs$/, why: 'this selector' },
  { re: /^scripts\/public-guard(\.test)?\.sh$|^\.githooks\/|^\.public-guard\.(allow|local\.example)$/, why: 'the public guard (public-guard runs for every change anyway)' },
  { re: /^\.github\//, why: 'GitHub Actions workflows (they run on GitHub; the suites they call are mapped by their own files)' },
  { re: /^scripts\/dev-restart\.sh$/, why: 'make dev' },
  { re: /^scripts\/(build-[a-z]+-wasm\.sh|deepfilter-wasm\.rs|deepfilter-crates\.mjs)$/, why: 'WebAssembly rebuild scripts (their output is committed and mapped)' },
  { re: /^scripts\/mumble-client-e2e\//, why: 'make e2e-mumble (outside the gate)' },
  { re: /^scripts\/shots\//, why: 'product screenshots (scripts/shots/run.sh, outside the gate)' },
  { re: /^web\/integration\/(speaker[^/]*|speaker-audio\.mjs)$/, why: 'make e2e-speaker (outside the gate)' },
  { re: /^web\/(audio|video)-lab\.html$|^web\/src\/(audio|video)\/lab\//, why: 'audio / video lab (outside the gate; web-test typechecks it)', web: true },
  { re: /^Dockerfile$|^\.dockerignore$|^\.forgejo\//, why: 'CI and the image (make image-test, not the local gate)' },
]

// --- web import graph ---------------------------------------------------------------

const EXT = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '.jsx', '.css', '/index.ts', '/index.tsx', '/index.js']

function resolveSpec(from, spec) {
  spec = spec.split('?')[0]
  if (!spec || /^(data:|https?:|#|\/\/)/.test(spec)) return null
  let base
  if (spec.startsWith('/')) base = path.join(ROOT, 'web', spec) // Vite root
  else if (spec.startsWith('.')) base = path.join(ROOT, path.dirname(from), spec)
  else return null // a package: package-lock.json covers it
  for (const e of EXT) {
    const p = rel(base + e)
    if (exists(p)) return p
  }
  // A directory (a test reading fixtures out of it): everything under it.
  try {
    if (fs.statSync(base).isDirectory()) return rel(base) + '/'
  } catch {}
  return null
}

// Whether a closure holds the file, directly or under a directory it holds.
function reaches(set, f) {
  if (set.has(f)) return true
  for (const d of set) if (d.endsWith('/') && f.startsWith(d)) return true
  return false
}

const parseCache = new Map()
// Edges out of one file: [{ to, glob }].
function edges(file) {
  if (parseCache.has(file)) return parseCache.get(file)
  const out = []
  let src = ''
  try {
    src = fs.readFileSync(path.join(ROOT, file), 'utf8')
  } catch {}
  const add = (spec, glob = false) => {
    const to = resolveSpec(file, spec)
    if (to) out.push({ to, glob })
  }
  const all = (re, glob) => {
    for (const m of src.matchAll(re)) add(m[1], glob)
  }
  if (/\.(html)$/.test(file)) {
    all(/<script[^>]*\ssrc=["']([^"']+)["']/g)
    all(/<link[^>]*\shref=["']([^"']+)["']/g)
  } else if (/\.css$/.test(file)) {
    all(/@import\s+(?:url\()?\s*["']([^"']+)["']/g)
    all(/url\(\s*["']?([^"')]+)["']?\s*\)/g)
  } else if (/\.(m?[jt]sx?|mts)$/.test(file)) {
    // `import type` / `export type` are erased: they reach nothing at run time
    // (web-test's typecheck covers them).
    for (const m of src.matchAll(/\b(import|export)\b(\s+type\b)?[^'"`;]*?\bfrom\s*["']([^"']+)["']/g)) if (!m[2]) add(m[3])
    all(/\bimport\s*["']([^"']+)["']/g)
    all(/\bimport\(\s*["']([^"']+)["']\s*\)/g)
    all(/new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g)
    all(/import\.meta\.glob(?:<[^>]*>)?\(\s*["']([^"']+)["']/g, true)
  }
  parseCache.set(file, out)
  return out
}

// Every file reachable from the entries. noGlob: leave out import.meta.glob
// edges (engineFactory's lazy engine/client.ts, which the fake engine never
// loads).
function closure(entries, { noGlob = false } = {}) {
  const seen = new Set()
  const stack = [...entries]
  while (stack.length) {
    const f = stack.pop()
    if (seen.has(f)) continue
    seen.add(f)
    if (f.endsWith('/')) continue
    for (const e of edges(f)) if (!(noGlob && e.glob)) stack.push(e.to)
  }
  return seen
}

// --- go -------------------------------------------------------------------------------

const MODULE = 'github.com/thenets/mumble-neo/server'
let goInfo
function go() {
  if (goInfo) return goInfo
  const run = (args) => execFileSync('go', args, { cwd: path.join(ROOT, 'server'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const pkgs = run(['list', '-f', '{{.ImportPath}}', './...']).trim().split('\n')
  const deps = (args) => new Set(run(['list', '-deps', '-test', '-f', '{{.ImportPath}}', ...args]).trim().split('\n').map((s) => s.replace(/ \[.*\]$/, '')))
  goInfo = {
    dirs: new Set(pkgs.map((p) => (p === MODULE ? 'server' : 'server/' + p.slice(MODULE.length + 1)))),
    binary: new Set(run(['list', '-deps', '-f', '{{.ImportPath}}', './cmd/mumble-neo']).trim().split('\n')),
    integration: deps(['./test/integration/...']),
    // Dependencies of the Go reference client used in the parity suite.
    libneo: new Set(run(['list', '-deps', '-f', '{{.ImportPath}}', './internal/libneo/...']).trim().split('\n')),
  }
  return goInfo
}
// The Go package a server/ file belongs to: its directory, or the nearest
// enclosing package directory (testdata, embedded assets).
function goPackage(file) {
  let d = path.posix.dirname(file)
  const { dirs } = go()
  while (d.startsWith('server')) {
    if (dirs.has(d)) return d === 'server' ? MODULE : MODULE + '/' + d.slice('server/'.length)
    d = path.posix.dirname(d)
  }
  return null
}

// --- changed files --------------------------------------------------------------------

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

// The tables above must name every suite the Makefile's E2E_ALL runs; a suite
// added there and not here would never be selected. Returns what is missing.
function untabled() {
  let mk = ''
  try {
    mk = fs.readFileSync(path.join(ROOT, 'Makefile'), 'utf8')
  } catch {
    return ['(no Makefile)']
  }
  const m = mk.match(/^E2E_ALL\s*:?=((?:.*\\\n)*.*)$/m)
  if (!m) return ['(no E2E_ALL in the Makefile)']
  const known = new Set([...Object.values(REAL), ...Object.values(FAKE), ...Object.values(LABS).map((l) => l.driver)])
  const real = m[1]
    .replace(/\\\n/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => path.posix.normalize(`web/integration/${s}`))
  // The lab and fake-engine suites: `LAB_URL=… node <script>` from web/.
  const labs = [...mk.matchAll(/LAB_URL=.*?\bnode\s+([\w./-]+\.mjs)/g)].map((x) => path.posix.normalize(`web/${x[1]}`))
  return [...real, ...labs].filter((s) => !known.has(s))
}
function changedFiles(opts) {
  if (opts.files) return opts.files
  const lines = (s) => s.split('\n').filter(Boolean)
  if (opts.commit) return lines(git(['diff', '--name-only', '--no-renames', `${opts.commit}^1`, opts.commit]))
  const set = new Set()
  let base
  try {
    base = git(['merge-base', opts.base, 'HEAD']).trim()
  } catch {
    console.error(`affected: cannot find a merge base with ${opts.base}; selecting the full gate`)
    return null
  }
  for (const f of lines(git(['diff', '--name-only', '--no-renames', base, 'HEAD']))) set.add(f)
  for (const f of lines(git(['diff', '--name-only', '--no-renames', 'HEAD']))) set.add(f)
  for (const f of lines(git(['ls-files', '--others', '--exclude-standard']))) set.add(f)
  return [...set].sort()
}

// --- selection -----------------------------------------------------------------------

function select(files) {
  const picked = new Map() // target -> [reasons]
  const why = (targets, reason) => {
    for (const t of targets) {
      if (!picked.has(t)) picked.set(t, [])
      if (!picked.get(t).includes(reason)) picked.get(t).push(reason)
    }
  }
  const perFile = []
  if (files === null) {
    why(GATE, 'no merge base: full gate')
    return { picked, perFile }
  }

  // The graphs, built once.
  const appFake = closure(['web/index.html'], { noGlob: true })
  const appReal = closure(['web/index.html'])
  // What the web unit tests load or read (fixtures under server/ included).
  const unitTests = ['web/src', 'web/build']
    .flatMap((d) => fs.readdirSync(path.join(ROOT, d), { recursive: true }).map((f) => `${d}/${f.split(path.sep).join('/')}`))
    .filter((f) => /\.test\.tsx?$/.test(f))
  const unit = closure(unitTests)
  const labGraph = Object.fromEntries(Object.entries(LABS).map(([t, l]) => [t, closure([l.page])]))
  const drivers = {}
  for (const [t, l] of Object.entries(LABS)) drivers[t] = closure([l.driver])
  for (const [t, d] of Object.entries({ ...FAKE, ...REAL })) drivers[t] = closure([d])
  // The native apps' VM suites drive the app with web/integration/native-e2e.mjs
  // and the browser harness: a change there selects them too.
  for (const [t, d] of Object.entries(NATIVE_E2E)) drivers[t] = closure([d])

  for (const f of files) {
    const out = []
    const note = (targets, reason) => {
      why(targets, `${f}: ${reason}`)
      out.push([targets, reason])
    }
    if (/^(core\/|proto\/|licenses\/(android|core)\/|web\/vendor\/rnnoise\/|scripts\/tools\/protoc)/.test(f) ||
        COPUS.test(f) || NEO_VPX.test(f)) note(ANDROID, 'Android native core, media, notices or protobuf input')
    if (NOTICES_INPUTS.test(f)) note(['notices-check'], 'an input of the third-party notices (make notices)')

    if (/^(proto\/|docs\/protocol\.md$|server\/internal\/(wire|e2ee|transport|session|libneo|netimpair)\/|server\/cmd\/libneo\/)/.test(f)) {
      note(['rust-interop'], 'native protocol compatibility against the Go server')
    }
    if (/^server\/internal\/(vp9|e2ee)\//.test(f)) note(RUST_CORE, 'shared media and encryption conformance vectors')
    if (/^(core\/|licenses\/core\/|\.github\/workflows\/rust-core\.yml$|(macos|dotnet)\/scripts\/libneo-rs\.sh$|dotnet\/scripts\/windows-rust-cc\.sh$)/.test(f)) {
      note(RUST_CORE, 'Rust client core, ABI and interop')
      // The production server and the crates it links: its own tests and
      // the browser suites, which run its binary.
      if (/^core\/(neo-(server|proto|e2ee|wire|transport)\/|vendor\/|Cargo\.(toml|lock)$)/.test(f)) {
        note(['integration', ...ALL_REAL], 'the production Rust server (core/target/release/mumble-neo): its tests and the browser suites that run it')
      }
      if (/^(core\/|macos\/scripts\/libneo-rs)/.test(f)) note(WATCH, 'watchOS Rust client')
      // The apps' libneo is the Rust core: core/neo-ffi and what it links.
      if (/^(core\/(neo-(proto|e2ee|wire|transport|client|ffi)\/|vendor\/|Cargo\.(toml|lock)$)|licenses\/core\/|macos\/scripts\/libneo-rs\.sh$)/.test(f)) {
        note([...MACOS, ...IOS], 'libneo of the macOS and iOS apps (LibNeo.xcframework)')
      }
      if (/^(core\/(neo-(proto|e2ee|wire|transport|client|ffi)\/|vendor\/|Cargo\.(toml|lock)$)|licenses\/core\/|dotnet\/scripts\/(libneo-rs|windows-rust-cc)\.sh$)/.test(f)) {
        note(DOTNET_ALL, 'libneo of the .NET apps (dotnet/native/<rid>/)')
      }
    } else if (GLOBAL.some((re) => re.test(f))) {
      note(GATE, 'build / harness file: full gate')
    } else if (/^proto\/libneo\//.test(f)) {
      // Only libneo (Go, lnpb), the macOS app (Swift, NeoProto) and the
      // .NET apps (C#, dotnet/src/Neo.Proto, generated at build time) use it.
      note(['proto-check', 'go-test', ...MACOS, ...IOS, ...DOTNET_ALL], 'libneo C ABI payloads: proto-check (lnpb), Go tests, the macOS and iOS apps (proto-swift-check, NeoProto), the .NET apps (Neo.Proto)')
    } else if (/^scripts\/tools\//.test(f)) {
      note(['proto-check', 'macos-unit', ...IOS], 'pinned code generators: proto-check, proto-swift-check in macos-unit, and the NeoProto ios-unit builds')
    } else if (f === 'scripts/lib/safe-rm.sh') {
      // Sourced only by scripts/tools/*.sh, macos/scripts/*.sh and dotnet/scripts/*.sh.
      note(['proto-check', ...MACOS, ...IOS, ...DOTNET], 'checked directory removal for the generator, macOS / iOS and .NET build scripts')
    } else if (LIBNEO_CMD.test(f)) {
      note(['go-test', 'rust-interop'], 'the Go reference libneo (no app builds from it; rust-interop compares the Rust core with it)')
    } else if (Object.values(NATIVE_E2E).includes(f)) {
      note([Object.keys(NATIVE_E2E).find((t) => NATIVE_E2E[t] === f)], 'the native app VM suite itself')
    } else if (f.startsWith('windows/vm/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(['windows-e2e'], 'Windows VM scripts (only the VM suite uses them)')
    } else if (f.startsWith('windows/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(WINDOWS_ALL, 'native Windows app (its own dotnet build over dotnet/; only its suites run it)')
    } else if (f.startsWith('linux/vm/') || f.startsWith('linux/test/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(['linux-e2e'], 'Linux VM scripts and suite (the VM suite drives the app through them)')
    } else if (f.startsWith('linux/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(LINUX, 'native Linux app (its own dotnet build over dotnet/, tested in the Linux VM)')
    } else if (f.startsWith('dotnet/') || f === 'global.json') {
      if (NEO_VPX.test(f)) note([...MACOS, ...IOS], "VP9 shim / libvpx pin: macos/scripts/vpx.sh builds the macOS and iOS apps' NeoVpx from it")
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(DOTNET_ALL, 'shared .NET code of the native clients (dotnet-unit, and the apps built from it)')
    } else if (f.startsWith('macos/')) {
      if (COPUS.test(f)) note(DOTNET_ALL, "vendored libopus: dotnet/scripts/native.sh builds the .NET apps' opus from it")
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else if (SHARED_PACKAGE.test(f)) note([...MACOS, ...IOS], 'the SwiftPM package and xcframeworks the macOS and iOS apps share (their suites run it)')
      else note(MACOS, 'native macOS app (its own SwiftPM build; only its suites run it)')
    } else if (/^ios\/(Watch(Widget|Tests)?\/|Resources\/Watch.*\.(entitlements|plist)$|watch\.yml$|scripts\/watch-)/.test(f)) {
      note(WATCH, 'watchOS voice and paired simulator handoff')
    } else if (f.startsWith('ios/')) {
      if (/^ios\/(Sources\/(WatchSync\/|MumbleNeoApp\.swift$)|project\.yml$)/.test(f)) note(WATCH, 'iPhone companion and watch configuration')
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(IOS, 'native iOS app (its xcodegen project over the macOS package; only its suites run it)')
    } else if (/^proto\//.test(f)) {
      note(GATE, 'protocol: proto-check and the full gate')
    } else if (f.startsWith('server/')) {
      if (reaches(unit, f)) note(['web-test'], 'read by a web unit test')
      serverFile(f, note)
    } else if (f.startsWith('web/')) {
      webFile(f, note, { appFake, appReal, labGraph, drivers, unit })
    } else if (APP_ICONS.test(f)) {
      note(['desktop-tauri-test', ...WINDOWS_ALL, ...LINUX], 'shared app icons: the Tauri picker\'s logo, the Windows and Linux apps\' logo and tray icons')
    } else if (APP_ART.test(f)) {
      note(['web-test'], 'the logo\'s source: a web unit test compares the web client\'s logo with it')
    } else if (f.startsWith('desktop-tauri/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(['desktop-tauri-test'], 'Tauri desktop app (its own cargo build; only cargo test and its smoke suite run it)')
    } else if (f.startsWith('android/')) {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(ANDROID, 'native Android app')
    } else {
      const inert = INERT.find((r) => r.re.test(f))
      if (inert) note([], inert.why)
      else note(GATE, 'no rule claims this file: full gate')
    }
    perFile.push([f, out])
  }
  if (files.length) why(['public-guard'], 'every change: scripts/public-guard.sh tree (seconds)')
  return { picked, perFile }
}

function serverFile(f, note) {
  const inert = INERT.find((r) => r.re.test(f))
  if (inert) return note([], inert.why)
  try {
    go()
  } catch (e) {
    return note(GATE, `go list failed (${String(e.stderr || e.message).trim().split('\n')[0]}): full gate`)
  }
  const pkg = goPackage(f)
  if (!pkg) return note(GATE, 'server file outside any Go package: full gate')
  const { binary, integration } = go()
  const short = pkg.slice(MODULE.length + 1) || '.'
  // go test's cache re-runs exactly the packages whose inputs changed.
  note(['go-test'], `Go package ${short}`)
  if (pkg === `${MODULE}/test/integration`) return note(['go-integration'], 'the Go integration suite itself')
  // The parity fixtures the Rust server's tests read (tests/parity.rs, names.rs).
  if (/^server\/internal\/(store\/sqlite|state)\/testdata\//.test(f)) note(['integration'], 'a Go fixture the Rust server tests read')
  // A _test.go file or a testdata fixture only reaches its own package's tests.
  const testOnly = /_test\.go$/.test(f) || /\/testdata\//.test(f)
  if (testOnly) return
  if (binary.has(pkg)) note(['notices-check'], `${short} is in server/bin/mumble-neo: its imports decide which Go modules the notices list`)
  if (integration.has(pkg)) note(['go-integration'], `${short} is in the Go integration suite's build`)
  if (go().libneo.has(pkg)) note(['rust-interop'], `${short} is in the Go reference libneo the Rust core is compared with`)
  const tool = SERVER_TOOLS.find((r) => r.re.test(f))
  if (tool) note(tool.suites, tool.why)
  if (!binary.has(pkg)) return
  note(['android-e2e'], 'native Android interoperability with the server')
  // In the server binary: the browser suites that run it.
  const area = SERVER_AREAS.find((r) => r.re.test(f))
  if (area) {
    if (area.suites.length) note(area.suites, area.why)
    else note([], area.why)
    return
  }
  note(ALL_REAL, `${short} is in server/bin/mumble-neo`)
}

function webFile(f, note, g) {
  if (f === 'web/src/net/proto/gen/neo/v1/neo_pb.ts') {
    // Generated from the proto; proto-check guards it.
    note(['proto-check'], 'generated protocol code')
  }
  const inert = INERT.find((r) => r.re.test(f))
  if (inert) {
    note(inert.web ? ['web-test'] : [], inert.why)
    return
  }
  // Suite drivers and their helpers.
  const ownDriver = Object.entries(g.drivers).filter(([, set]) => set.has(f)).map(([t]) => t)
  if (ownDriver.length) note(ownDriver, 'suite script or its helper')

  // A declaration file types its .mjs for the typecheck: the .mjs's suites.
  if (/\.d\.mts$/.test(f)) {
    const js = f.replace(/\.d\.mts$/, '.mjs')
    const suites = Object.entries(g.drivers).filter(([, set]) => set.has(js)).map(([t]) => t)
    note(['web-test', ...suites], `types ${js}`)
    return
  }
  const isUnit = /\.test\.[mc]?[jt]sx?$/.test(f) || /^web\/src\/.*\/testdata\//.test(f)
  const inSrc = /^web\/(src|vendor|build)\//.test(f) || /^web\/[^/]+\.html$/.test(f)
  // tsc and vitest never look at a stylesheet.
  if (inSrc && !/\.css$/.test(f)) note(['web-test'], isUnit ? 'unit test' : 'typecheck and unit tests')
  else if (reaches(g.unit, f)) note(['web-test'], 'read by a web unit test')
  if (isUnit) return

  for (const [t, set] of Object.entries(g.labGraph)) if (set.has(f)) note([t], `in ${LABS[t].page}'s import graph`)

  if (g.appFake.has(f) || g.appReal.has(f)) {
    const engineOnly = !g.appFake.has(f)
    const area = UI_AREAS.find((r) => r.re.test(f))
    if (engineOnly) {
      // Only the real engine (engine/client.ts, its worker, worklets) loads it.
      if (/^web\/src\/(video\/camera[^/]*|engine\/camera)\.ts$/.test(f)) note(['e2e-camera'], 'real engine: camera')
      else if (/^web\/src\/video\//.test(f)) note(['e2e-screenshare', 'e2e-screenshare-net', 'e2e-camera'], 'real engine: video (screen shares and cameras)')
      else note(ALL_REAL, 'real engine (not loaded by the fake-engine suites)')
    } else if (area) {
      note(area.suites, area.why)
    } else {
      note(ALL_APP, 'in the app (web/index.html), no narrower rule')
    }
    return
  }
  if (ownDriver.length || Object.values(g.labGraph).some((s) => s.has(f))) return
  if (inSrc) {
    if (!exists(f)) note([], 'deleted (its importers are in the diff; typecheck proves none is left)')
    else note([], 'reached by no page and no suite')
    return
  }
  note(GATE, 'no rule claims this file: full gate')
}

// --- main -----------------------------------------------------------------------------

function parseOpts(argv) {
  const o = { base: process.env.BASE || 'origin/main', mode: 'run', keepGoing: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') o.base = argv[++i]
    else if (a === '--commit') o.commit = argv[++i]
    else if (a === '--files') o.files = argv.splice(i + 1)
    else if (a === '--dry-run' || a === '-n') o.mode = 'dry'
    else if (a === '--list') o.mode = 'list'
    else if (a === '--prereqs') o.mode = 'prereqs'
    else if (a === '--json') o.mode = 'json'
    else if (a === '--full') o.full = true
    else if (a === '--graph') o.graph = argv[++i]
    else if (a === '-k' || a === '--keep-going') o.keepGoing = true
    else if (a === '-h' || a === '--help') {
      const head = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
      console.log(head.slice(1, head.findIndex((l) => l.startsWith('import'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
      process.exit(0)
    } else {
      console.error(`affected: unknown argument ${a} (try --help)`)
      process.exit(2)
    }
  }
  return o
}

const opts = parseOpts(process.argv.slice(2))
if (opts.graph) {
  // Debugging: the files one page or suite reaches.
  const g = opts.graph
  const set =
    g === 'app' ? closure(['web/index.html'], { noGlob: true })
    : g === 'app-real' ? closure(['web/index.html'])
    : LABS[g] ? closure([LABS[g].page])
    : FAKE[g] || REAL[g] || DESKTOP[g] ? closure([FAKE[g] || REAL[g] || DESKTOP[g]])
    : null
  if (!set) {
    console.error(`affected: --graph takes app, app-real, ${Object.keys(LABS).join(', ')} or a suite target`)
    process.exit(2)
  }
  console.log([...set].sort().join('\n'))
  process.exit(0)
}
const missing = untabled()
if (missing.length) {
  console.error(`affected: the Makefile runs suites scripts/affected.mjs does not know (${missing.join(' ')}): selecting the full gate; add them to LABS, FAKE or REAL`)
  opts.full = true
}
const files = opts.full ? null : changedFiles(opts)
const { picked, perFile } = opts.full ? { picked: new Map(GATE.map((t) => [t, ['--full']])), perFile: [] } : select(files)
const targets = GATE.filter((t) => picked.has(t))
const prereqs = targets.some((t) => t in REAL || t in DESKTOP) ? ['server'] : []

if (opts.mode === 'list') {
  if (targets.length) console.log(targets.join('\n'))
  process.exit(0)
}
if (opts.mode === 'prereqs') {
  if (prereqs.length) console.log(prereqs.join('\n'))
  process.exit(0)
}
if (opts.mode === 'json') {
  console.log(JSON.stringify({ files, targets, prereqs, skipped: GATE.filter((t) => !picked.has(t)), reasons: Object.fromEntries(picked) }, null, 2))
  process.exit(0)
}

const from = opts.files ? '--files' : opts.commit ? `commit ${opts.commit}` : `${opts.base} + working tree`
console.log(`==> ${files ? files.length : '?'} changed file(s) (${from})`)
for (const [f, out] of perFile) {
  for (const [t, reason] of out) console.log(`    ${f}  ->  ${t.length === GATE.length ? 'FULL GATE' : t.length ? t.join(' ') : '(nothing)'}  [${reason}]`)
}
console.log(`==> selected ${targets.length} of ${GATE.length}: ${targets.join(' ') || '(none)'}`)
const skipped = GATE.filter((t) => !picked.has(t))
if (skipped.length) console.log(`    skipped: ${skipped.join(' ')}`)
if (opts.mode === 'dry' || !targets.length) process.exit(0)

// The selected targets run through scripts/gate.sh, in parallel (JOBS), under
// its suite names; proto-check is not a gate suite and runs first, alone.
const GATE_NAME = {
  'go-test': 'go', 'web-test': 'vitest', integration: 'integration', 'go-integration': 'go-integration', 'notices-check': 'notices',
  e2e: 'e2e', 'e2e-real': 'voice', 'e2e-default': 'default-voice',
  'test-join': 'join', 'test-settings': 'settings', 'test-status': 'status', 'test-unsupported': 'unsupported',
  'desktop-tauri-test': 'desktop-tauri',
  'android-test': 'android',
  'android-e2e': 'android-e2e',
  'macos-unit': 'macos-unit',
  'ios-unit': 'ios-unit',
  'ios-e2e': 'ios-e2e',
  'watch-unit': 'watch-unit',
  'watch-e2e': 'watch-e2e',
  'macos-e2e': 'macos-e2e',
  'dotnet-unit': 'dotnet-unit',
  'windows-e2e': 'windows-e2e',
  'linux-unit': 'linux-unit',
  'linux-e2e': 'linux-e2e',
}
const gateName = (t) => GATE_NAME[t] ?? (t in LABS || t in FAKE ? t : t.replace(/^e2e-/, ''))
if (targets.includes('proto-check')) {
  console.log('\n=== make proto-check')
  const r = spawnSync('make', ['--no-print-directory', 'proto-check'], { cwd: ROOT, stdio: 'inherit' })
  if (r.status !== 0 && !opts.keepGoing) process.exit(r.status ?? 1)
}
const suites = targets.filter((t) => t !== 'proto-check').map(gateName)
console.log(`\n=== scripts/gate.sh ${suites.join(' ')}`)
const r = spawnSync(path.join(ROOT, 'scripts/gate.sh'), suites, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...(prereqs.length ? {} : { GATE_BUILD: '0' }) } })
process.exit(r.status ?? 1)
