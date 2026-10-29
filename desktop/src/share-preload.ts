// The screen-share picker window's preload: window.neoShare, on that page only.

import { contextBridge, ipcRenderer } from 'electron'

import { IPC } from './ipc'

if (location.protocol === 'file:' && /\/share\.html$/.test(location.pathname)) {
  contextBridge.exposeInMainWorld('neoShare', {
    sources: () => ipcRenderer.invoke(IPC.shareSources),
    choose: (choice: { id: string; audio: boolean } | null) => ipcRenderer.send(IPC.shareChoose, choice),
  })
}
