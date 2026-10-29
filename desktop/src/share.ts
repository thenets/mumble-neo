// Screen sharing: getDisplayMedia() in the page lands here. Electron has no
// picker of its own, so the app shows one (static/share.html): every screen
// and window desktopCapturer lists, with thumbnails, and "Share system
// audio" where Chromium can capture it (loopback: Windows only; on macOS and
// Linux the share is picture only). Cancel, Escape or closing it refuses
// the request, as the browser's own picker would.
//
// On Linux under Wayland, desktopCapturer goes through the desktop portal,
// which shows its own dialog; the list here then has one entry that stands
// for whatever the user picks there.

import path from 'node:path'
import { BrowserWindow, desktopCapturer, ipcMain, type Session } from 'electron'

import { IPC, type ShareOffer } from './ipc'
import { record, TEST } from './testmode'

const AUDIO = process.platform === 'win32'

let picker: BrowserWindow | null = null
let pending: { resolve: (choice: { id: string; audio: boolean } | null) => void; offer: ShareOffer } | null = null

export function install(session: Session, allowed: (origin: string) => boolean, parent: () => BrowserWindow | null): void {
  ipcMain.handle(IPC.shareSources, (e) => (picker && e.sender === picker.webContents ? pending?.offer ?? null : null))
  ipcMain.on(IPC.shareChoose, (e, choice: { id: string; audio: boolean } | null) => {
    if (!picker || e.sender !== picker.webContents || !pending) return
    const p = pending
    pending = null
    p.resolve(choice && typeof choice.id === 'string' ? { id: choice.id, audio: Boolean(choice.audio) } : null)
    picker.close()
  })

  session.setDisplayMediaRequestHandler((request, callback) => {
    if (!allowed(request.securityOrigin) || !request.videoRequested) {
      record({ kind: 'share-refused', origin: request.securityOrigin })
      callback(null)
      return
    }
    void choose(request.audioRequested, parent()).then(
      ({ choice, sources }) => {
        const source = choice && sources.find((s) => s.id === choice.id)
        if (!source) return callback(null)
        callback(AUDIO && choice.audio && request.audioRequested ? { video: source, audio: 'loopback' } : { video: source })
      },
      (err) => {
        console.error(`mumble-neo: screen share picker failed: ${String(err)}`)
        callback(null)
      },
    )
  })
}

async function choose(audioRequested: boolean, parent: BrowserWindow | null) {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true })
  const offer: ShareOffer = {
    sources: sources.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.id.startsWith('screen:') ? 'screen' : 'window',
      thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    })),
    audio: AUDIO,
    audioRequested,
  }
  record({ kind: 'share-offer', sources: offer.sources.length })
  // A second request while the picker is open replaces the first (refused).
  pending?.resolve(null)
  const choice = await new Promise<{ id: string; audio: boolean } | null>((resolve) => {
    pending = { resolve, offer }
    if (!picker) open(parent)
    else picker.webContents.reload()
  })
  return { choice, sources }
}

function open(parent: BrowserWindow | null): void {
  picker = new BrowserWindow({
    parent: parent ?? undefined,
    modal: Boolean(parent),
    width: 760,
    height: 560,
    minWidth: 480,
    minHeight: 360,
    title: 'Share your screen',
    show: !TEST || process.env.MUMBLE_NEO_DESKTOP_TEST_SHOW === '1',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'share-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Its own in-memory session: nothing of the server's.
      partition: 'mumble-neo-share-picker',
    },
  })
  picker.setMenu(null)
  picker.webContents.on('will-navigate', (e) => e.preventDefault())
  picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  picker.on('closed', () => {
    picker = null
    pending?.resolve(null)
    pending = null
  })
  void picker.loadFile(path.join(__dirname, 'static', 'share.html'))
}

/** For the tests: the picker window, if one is open. */
export function pickerWindow(): BrowserWindow | null {
  return picker
}
