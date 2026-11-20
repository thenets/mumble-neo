// Mumble Neo desktop: the main process.
//
// A thin shell. The app bundles no web client: the Go server serves it (and
// updates it, docs/deployment.md "Updating"), and the client keeps its
// identity key in IndexedDB per origin, so the window simply loads
// https://<server>/ in a persistent session partition, where that key
// survives restarts as it would in a browser profile. What the app adds:
//
//   - a server picker (static/picker.html) on first run and on "Switch
//     server"; the last server opens directly on the next launch;
//     mumble-neo://host:port links open a server (one instance: a second
//     launch hands its link to the first);
//   - trust on first use for a self-signed page certificate (certs.ts);
//   - window.neoDesktop on the server's origin only (preload.ts, bridge.d.ts):
//     global push-to-talk (ptt.ts), the unread badge and the tray (tray.ts);
//   - a screen-share picker for getDisplayMedia (share.ts);
//   - the walls: context isolation, sandboxed renderers, no Node in pages,
//     top-level navigation only within the chosen origin (other links open
//     in the system browser), permissions only for the chosen origin.

import path from 'node:path'
import { app, BrowserWindow, globalShortcut, ipcMain, Menu, screen, session, shell, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Session } from 'electron'

import { deepLinkIn, normalize, originOf, pageOf, SCHEME } from './address'
import type { NeoDesktopStatus } from './bridge'
import * as certs from './certs'
import { IPC, type PickerState } from './ipc'
import * as ptt from './ptt'
import * as share from './share'
import * as store from './store'
import { record, TEST } from './testmode'
import * as tray from './tray'

// One partition for every server: the storage inside it is per origin anyway.
const PARTITION = 'persist:mumble-neo'
const PICKER = path.join(__dirname, 'static', 'picker.html')

// The tests (and anyone keeping two profiles) point userData elsewhere.
if (process.env.MUMBLE_NEO_DESKTOP_USER_DATA) app.setPath('userData', path.resolve(process.env.MUMBLE_NEO_DESKTOP_USER_DATA))
// Global shortcuts on Wayland go through the desktop portal (ptt.ts).
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')

let win: BrowserWindow | null = null
let ses: Session
/** The chosen server's address and origin; null while the picker shows. */
let chosen: string | null = null
let origin: string | null = null
let notice: PickerState['notice'] = null
let quitting = false
let pendingLink: string | null = deepLinkIn(process.argv)

// --- one instance, deep links -------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  // The running instance gets our argv (second-instance) and opens the link.
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    const link = deepLinkIn(argv)
    record({ kind: 'second-instance', link })
    if (link) openServer(link)
    showWindow()
  })
  // macOS delivers links as an event, also the one that launched the app.
  app.on('open-url', (e, url) => {
    e.preventDefault()
    const link = normalize(url)
    if (!link) return
    if (app.isReady() && win) {
      openServer(link)
      showWindow()
    } else pendingLink = link
  })
  app.whenReady().then(start, (err) => {
    console.error(err)
    app.exit(1)
  })
}

function registerProtocol(): void {
  // Only an installed app claims the scheme: a dev run or the tests must not
  // rewrite the system's handler for it.
  if (!app.isPackaged || TEST) return
  app.setAsDefaultProtocolClient(SCHEME)
}

// --- start-up ---------------------------------------------------------------

function start(): void {
  store.load()
  registerProtocol()
  ses = session.fromPartition(PARTITION)
  certs.install(ses, {
    current: () => chosen,
    window: () => win,
    refused: (address, message) => {
      if (chosen === address) showPicker({ kind: 'error', text: message })
      else notice = { kind: 'error', text: message }
    },
  })
  guardPermissions(ses)
  share.install(ses, isChosenOrigin, () => win)
  installIpc()
  ptt.onChange((down) => {
    record({ kind: 'ptt', down })
    if (win && origin && sameOrigin(win.webContents.getURL(), origin)) win.webContents.send(IPC.ptt, down)
  })

  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-attach-webview', (ev) => ev.preventDefault())
  })

  createWindow()
  tray.install(() => win, quit)
  buildMenu()

  const first = pendingLink ?? normalize(process.env.MUMBLE_NEO_DESKTOP_SERVER ?? '') ?? store.get().last
  pendingLink = null
  if (first) openServer(first)
  else showPicker(null)
}

function createWindow(): void {
  const b = visibleBounds(store.get().bounds)
  win = new BrowserWindow({
    ...(b ? { x: b.x, y: b.y, width: b.width, height: b.height } : { width: 1280, height: 860 }),
    minWidth: 360,
    minHeight: 480,
    show: false,
    title: 'Mumble Neo',
    backgroundColor: '#0b2a3a',
    icon: process.platform === 'linux' ? path.join(__dirname, 'icons', 'icon.png') : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      partition: PARTITION,
      // A voice app keeps running while hidden or behind other windows.
      backgroundThrottling: false,
    },
  })
  if (store.get().bounds?.maximized) win.maximize()
  win.once('ready-to-show', () => win?.show())

  const wc = win.webContents
  // Top-level navigation stays on the chosen origin. Anything else the page
  // tries (a link, a redirect, a script) is stopped; web links go to the
  // system browser instead.
  wc.on('will-navigate', (e) => {
    if (origin && sameOrigin(e.url, origin)) return
    e.preventDefault()
    record({ kind: 'navigation-blocked', url: e.url })
    openExternal(e.url)
  })
  wc.on('will-redirect', (e) => {
    if (!e.isMainFrame || (origin && sameOrigin(e.url, origin))) return
    e.preventDefault()
    record({ kind: 'redirect-blocked', url: e.url })
  })
  wc.setWindowOpenHandler(({ url }) => {
    record({ kind: 'window-open-blocked', url })
    openExternal(url)
    return { action: 'deny' }
  })
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    // -3: aborted by another navigation, nothing went wrong.
    if (!isMainFrame || code === -3 || !chosen || !sameOrigin(url, originOf(chosen))) return
    record({ kind: 'load-failed', url, code, description })
    if (!notice) notice = { kind: 'error', text: `Could not open ${chosen}: ${description} (${code}).` }
    showPicker(notice)
  })
  wc.on('did-finish-load', () => {
    const url = wc.getURL()
    if (chosen && origin && sameOrigin(url, origin)) {
      store.touchServer(chosen)
      notice = null
      record({ kind: 'server-loaded', address: chosen, url })
    } else if (url.startsWith('file:')) record({ kind: 'picker-loaded' })
  })
  wc.on('page-title-updated', (e, title) => {
    // The page's own title, with the app's name behind it.
    e.preventDefault()
    win?.setTitle(title && title !== 'Mumble Neo' ? `${title} · Mumble Neo` : 'Mumble Neo')
  })

  let saveTimer: NodeJS.Timeout | null = null
  const saveBounds = () => {
    if (!win || win.isMinimized() || win.isFullScreen()) return
    const nb = win.getNormalBounds()
    store.update((c) => (c.bounds = { ...nb, maximized: win?.isMaximized() ?? false }))
  }
  const later = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(saveBounds, 500)
  }
  win.on('resize', later)
  win.on('move', later)
  win.on('maximize', later)
  win.on('unmaximize', later)
  win.on('show', () => tray.refresh())
  win.on('hide', () => tray.refresh())
  win.on('close', (e) => {
    saveBounds()
    if (quitting) return
    // macOS keeps apps running with no window; elsewhere the tray can.
    if (process.platform === 'darwin' || tray.keepsRunning()) {
      e.preventDefault()
      win?.hide()
    }
  })
  win.on('closed', () => {
    win = null
    if (process.platform !== 'darwin') quit()
  })
}

/** Saved bounds, if they still land on a connected display. */
function visibleBounds(b: store.Bounds | null): store.Bounds | null {
  if (!b || b.width < 200 || b.height < 200) return null
  const area = screen.getDisplayMatching(b).workArea
  const overlapX = Math.min(b.x + b.width, area.x + area.width) - Math.max(b.x, area.x)
  const overlapY = Math.min(b.y + b.height, area.y + area.height) - Math.max(b.y, area.y)
  return overlapX >= 100 && overlapY >= 100 ? b : null
}

function showWindow(): void {
  if (!win) createWindow()
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function quit(): void {
  quitting = true
  app.quit()
}

app.on('before-quit', () => {
  quitting = true
  ptt.shutdown()
  globalShortcut.unregisterAll()
  tray.destroy()
})
app.on('activate', () => showWindow())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') quit()
})

// --- servers and the picker --------------------------------------------------

function openServer(address: string): void {
  if (!win) createWindow()
  leaveServer()
  chosen = address
  origin = originOf(address)
  // A clean verdict cache: a pin forgotten or a "no" answered before is asked again.
  certs.reset(ses)
  tray.setServer(address)
  buildMenu()
  record({ kind: 'open-server', address })
  void win!.loadURL(pageOf(address)).catch(() => undefined) // did-fail-load handles it
}

function showPicker(n: PickerState['notice']): void {
  if (!win) createWindow()
  leaveServer()
  notice = n
  chosen = null
  origin = null
  tray.setServer(null)
  buildMenu()
  void win!.loadFile(PICKER).catch(() => undefined)
}

/** What a server's page set up in the app ends with it. */
function leaveServer(): void {
  ptt.set(null)
  tray.setBadge(0, win)
}

function switchServer(): void {
  store.update((c) => (c.last = null))
  showPicker(null)
}

// --- who may ask for what ------------------------------------------------------

function sameOrigin(url: string, o: string): boolean {
  try {
    return new URL(url).origin === o
  } catch {
    return false
  }
}

function isChosenOrigin(o: string): boolean {
  return Boolean(origin) && (o === origin || sameOrigin(o, origin!))
}

/** From the main window's top frame, on the chosen server's origin. */
function fromServer(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const f = e.senderFrame
  return Boolean(win && origin && e.sender === win.webContents && f && f === e.sender.mainFrame && sameOrigin(f.url, origin))
}

/** From the main window's top frame, on the bundled picker page. */
function fromPicker(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const f = e.senderFrame
  if (!win || e.sender !== win.webContents || !f || f !== e.sender.mainFrame) return false
  try {
    const u = new URL(f.url)
    return u.protocol === 'file:' && path.resolve(decodeURIComponent(u.pathname.replace(/^\/([A-Za-z]:)/, '$1'))) === path.resolve(PICKER)
  } catch {
    return false
  }
}

// The web client needs the microphone and the camera ('media': Electron
// asks once per getUserMedia, with details.mediaTypes 'audio' and/or
// 'video', and the check handler answers enumerateDevices' labels for both),
// notifications, the clipboard (copy, paste pictures), fullscreen (the
// screen viewer, the photo viewer), screen capture (getDisplayMedia, then
// share.ts picks the source), the speaker choice (setSinkId) and persistent
// storage (its identity key). Nothing else, and only for the chosen server.
const GRANT = new Set<string>([
  'media',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'display-capture',
  'speaker-selection',
  'persistent-storage',
])

function guardPermissions(s: Session): void {
  s.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const ok = GRANT.has(permission) && isChosenOrigin(details.requestingUrl)
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    record({ kind: 'permission', permission, origin: details.requestingUrl, granted: ok, ...(mediaTypes ? { mediaTypes } : {}) })
    callback(ok)
  })
  s.setPermissionCheckHandler((_wc, permission, requestingOrigin) => GRANT.has(permission) && isChosenOrigin(requestingOrigin))
  // No WebUSB, WebHID, serial or Bluetooth for anyone.
  s.setDevicePermissionHandler(() => false)
}

function openExternal(url: string): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return
  }
  if (!['https:', 'http:', 'mailto:'].includes(u.protocol)) return
  record({ kind: 'open-external', url })
  if (TEST) return
  void shell.openExternal(u.href)
}

// --- IPC -------------------------------------------------------------------------

function installIpc(): void {
  // Sync: the preload decides with it whether to expose window.neoDesktop.
  ipcMain.on(IPC.origin, (e) => {
    e.returnValue = win && e.sender === win.webContents && origin ? origin : ''
  })

  ipcMain.handle(IPC.pttKey, (e, acc: unknown) => {
    if (!fromServer(e)) return { ok: false, error: 'not allowed from this page' }
    if (acc !== null && typeof acc !== 'string') return { ok: false, error: 'the key must be a string or null' }
    const r = ptt.set(acc)
    store.update((c) => (c.pttKey = r.ok ? acc : null))
    record({ kind: 'ptt-key', accelerator: acc, ...r })
    return r
  })
  ipcMain.on(IPC.badge, (e, count: unknown) => {
    if (fromServer(e) && typeof count === 'number') tray.setBadge(count, win)
  })
  ipcMain.on(IPC.status, (e, s: unknown) => {
    if (fromServer(e) && s && typeof s === 'object') tray.setStatus(s as NeoDesktopStatus)
  })
  ipcMain.on(IPC.switchServer, (e) => {
    if (fromServer(e)) switchServer()
  })

  ipcMain.handle(IPC.pickerState, (e): PickerState | null => {
    if (!fromPicker(e)) return null
    const c = store.get()
    return {
      servers: c.servers.map((s) => ({ ...s, pinned: Boolean(c.pins[s.address]) })),
      last: c.last,
      notice,
      version: app.getVersion(),
    }
  })
  ipcMain.handle(IPC.pickerOpen, (e, input: unknown) => {
    if (!fromPicker(e) || typeof input !== 'string') return { ok: false, error: 'not allowed' }
    const address = normalize(input)
    if (!address) return { ok: false, error: 'That is not a server address. Type host:port, for example voice.example.com:8443.' }
    notice = null
    openServer(address)
    return { ok: true, address }
  })
  ipcMain.handle(IPC.pickerForget, (e, address: unknown) => {
    if (!fromPicker(e) || typeof address !== 'string') return false
    store.forgetServer(address)
    if (notice?.text.includes(address)) notice = null
    return true
  })
}

// --- the menu -----------------------------------------------------------------------

function buildMenu(): void {
  const mac = process.platform === 'darwin'
  const serverItems: MenuItemConstructorOptions[] = [
    { label: 'Switch Server…', accelerator: 'CommandOrControl+Shift+S', click: switchServer, enabled: Boolean(chosen) },
    { type: 'separator' },
  ]
  const template: MenuItemConstructorOptions[] = [
    ...(mac
      ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, ...serverItems, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { label: 'Quit Mumble Neo', accelerator: 'Command+Q', click: quit }] } as MenuItemConstructorOptions]
      : [{ label: '&File', submenu: [...serverItems, { label: 'Quit', accelerator: 'Control+Q', click: quit }] } as MenuItemConstructorOptions]),
    { role: 'editMenu' },
    {
      label: '&View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
