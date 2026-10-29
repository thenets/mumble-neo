// The tray icon and the unread badge.
//
// The tray shows the session's state (window.neoDesktop.setStatus): a dot on
// the icon for talking (green), muted (amber), deafened (red), and a grey
// icon while not connected; the tooltip says the same in words. Its menu:
// show / hide the window, the state, "Keep running in the tray", Quit.
//
// The badge (setBadge) is the dock count on macOS, the launcher count on
// Linux desktops that implement the Unity launcher API (others ignore it),
// and an overlay icon on the Windows taskbar button.

import path from 'node:path'
import { app, Menu, nativeImage, Tray, type BrowserWindow, type NativeImage } from 'electron'

import type { NeoDesktopStatus } from './bridge'
import * as store from './store'
import { record } from './testmode'

const icons = path.join(__dirname, 'icons')
const image = (name: string): NativeImage => nativeImage.createFromPath(path.join(icons, name))

let tray: Tray | null = null
let status: NeoDesktopStatus | null = null
let server: string | null = null
let getWindow: () => BrowserWindow | null = () => null
let quit: () => void = () => app.quit()

type State = 'offline' | 'idle' | 'talking' | 'muted' | 'deafened'

function state(): State {
  if (!status?.connected) return 'offline'
  if (status.deafened) return 'deafened'
  if (status.muted) return 'muted'
  return status.talking ? 'talking' : 'idle'
}

const WORDS: Record<State, string> = {
  offline: 'not connected',
  idle: 'connected',
  talking: 'talking',
  muted: 'muted',
  deafened: 'deafened',
}

export function install(win: () => BrowserWindow | null, onQuit: () => void): void {
  getWindow = win
  quit = onQuit
  try {
    tray = new Tray(image(`tray-offline.png`))
  } catch (err) {
    // No tray on this desktop (no StatusNotifier host): the app works without it.
    console.error(`mumble-neo: no tray icon: ${String(err)}`)
    tray = null
    return
  }
  tray.on('click', toggleWindow)
  refresh()
}

function toggleWindow(): void {
  const w = getWindow()
  if (!w) return
  if (w.isVisible() && w.isFocused()) w.hide()
  else {
    w.show()
    w.focus()
  }
}

export function setServer(address: string | null): void {
  server = address
  if (!address) status = null
  refresh()
}

export function setStatus(s: NeoDesktopStatus): void {
  status = {
    connected: Boolean(s.connected),
    muted: Boolean(s.muted),
    deafened: Boolean(s.deafened),
    talking: Boolean(s.talking),
  }
  record({ kind: 'status', ...status })
  refresh()
}

export function refresh(): void {
  if (!tray) return
  const st = state()
  const where = server ? ` (${server})` : ''
  tray.setImage(image(`tray-${st}.png`))
  tray.setToolTip(`Mumble Neo: ${WORDS[st]}${where}`)
  const w = getWindow()
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: w?.isVisible() ? 'Hide Mumble Neo' : 'Show Mumble Neo', click: toggleWindow },
      { type: 'separator' },
      { label: `${WORDS[st][0].toUpperCase()}${WORDS[st].slice(1)}${where}`, enabled: false },
      { type: 'separator' },
      {
        label: 'Keep running in the tray when closed',
        type: 'checkbox',
        checked: store.get().closeToTray,
        click: (item) => store.update((c) => (c.closeToTray = item.checked)),
      },
      { label: 'Quit', click: quit },
    ]),
  )
}

/** Whether closing the window should hide it instead (there is a tray to bring it back). */
export function keepsRunning(): boolean {
  return Boolean(tray) && store.get().closeToTray
}

export function setBadge(count: number, win: BrowserWindow | null): void {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  record({ kind: 'badge', count: n })
  if (process.platform === 'win32') {
    if (!win) return
    if (n === 0) win.setOverlayIcon(null, '')
    else win.setOverlayIcon(image(`badge-${n > 9 ? '9plus' : n}.png`), `${n} unread`)
    return
  }
  app.setBadgeCount(n)
}

export function destroy(): void {
  tray?.destroy()
  tray = null
}
