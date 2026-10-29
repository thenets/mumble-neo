// IPC channel names, shared by the main process and the preloads. Every
// handler in main checks who sent the message (main.ts: fromServer,
// fromPicker), so a channel name is not a capability.

export const IPC = {
  // Sync, from the main window's preload: the chosen server's origin, or ''.
  origin: 'neo:origin',
  // Server origin only (window.neoDesktop).
  pttKey: 'neo:ptt-key',
  ptt: 'neo:ptt', // main -> renderer: boolean
  badge: 'neo:badge',
  status: 'neo:status',
  switchServer: 'neo:switch-server',
  // The bundled picker page only (window.neoPicker).
  pickerState: 'neo:picker-state',
  pickerOpen: 'neo:picker-open',
  pickerForget: 'neo:picker-forget',
  // The screen-share picker window only (window.neoShare).
  shareSources: 'neo:share-sources',
  shareChoose: 'neo:share-choose',
} as const

/** What the picker page shows. */
export interface PickerState {
  servers: { address: string; lastUsed: number; pinned: boolean }[]
  last: string | null
  /** A message to show above the form (a refused certificate, a bad deep link). */
  notice: { kind: 'error' | 'info'; text: string } | null
  version: string
}

/** One capturable screen or window for the share picker. */
export interface ShareSource {
  id: string
  name: string
  kind: 'screen' | 'window'
  thumbnail: string // data: URL
  icon: string | null
}

export interface ShareOffer {
  sources: ShareSource[]
  /** Whether system audio can be shared with the picture on this platform. */
  audio: boolean
  audioRequested: boolean
}
