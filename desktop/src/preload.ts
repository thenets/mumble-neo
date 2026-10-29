// The main window's preload. It runs (sandboxed, isolated from the page) on
// every page the window loads and exposes:
//
//   window.neoDesktop  on the chosen server's origin only (bridge.d.ts);
//   window.neoPicker   on the bundled server picker only.
//
// Nothing on any other page. The main process checks the sender of every
// message again (main.ts fromServer / fromPicker); this only keeps the
// objects out of pages that have no use for them.

import { contextBridge, ipcRenderer } from 'electron'

import type { NeoDesktop, NeoDesktopStatus } from './bridge'
import { IPC } from './ipc'

declare const __APP_VERSION__: string

const here = location.origin
const server = ipcRenderer.sendSync(IPC.origin) as string

if (server && here === server) {
  const bridge: NeoDesktop = {
    version: __APP_VERSION__,
    platform: process.platform as NeoDesktop['platform'],
    onPushToTalk(cb) {
      if (typeof cb !== 'function') throw new TypeError('onPushToTalk takes a function')
      const listener = (_e: unknown, down: unknown) => cb(Boolean(down))
      ipcRenderer.on(IPC.ptt, listener)
      return () => {
        ipcRenderer.removeListener(IPC.ptt, listener)
      }
    },
    setPushToTalkKey(accelerator) {
      return ipcRenderer.invoke(IPC.pttKey, accelerator)
    },
    setBadge(count) {
      ipcRenderer.send(IPC.badge, Number(count) || 0)
    },
    setStatus(s: NeoDesktopStatus) {
      ipcRenderer.send(IPC.status, {
        connected: Boolean(s?.connected),
        muted: Boolean(s?.muted),
        deafened: Boolean(s?.deafened),
        talking: Boolean(s?.talking),
      })
    },
    switchServer() {
      ipcRenderer.send(IPC.switchServer)
    },
  }
  contextBridge.exposeInMainWorld('neoDesktop', bridge)
} else if (location.protocol === 'file:' && /\/picker\.html$/.test(location.pathname)) {
  contextBridge.exposeInMainWorld('neoPicker', {
    state: () => ipcRenderer.invoke(IPC.pickerState),
    open: (address: string) => ipcRenderer.invoke(IPC.pickerOpen, String(address)),
    forget: (address: string) => ipcRenderer.invoke(IPC.pickerForget, String(address)),
  })
}
