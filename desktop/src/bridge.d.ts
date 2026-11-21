// The desktop bridge: what the app's preload exposes to the web client as
// window.neoDesktop, on the chosen server's origin only (never on the picker
// or any other origin). The web client implements its side against exactly
// this; a change here is a change to both.

export interface NeoDesktopStatus {
  connected: boolean
  muted: boolean
  deafened: boolean
  talking: boolean
}

export interface NeoDesktopPushToTalkResult {
  ok: boolean
  /** 'hold': real key down / up from a system hook; 'toggle': each press flips it (globalShortcut). */
  mode?: 'hold' | 'toggle'
  error?: string
}

export interface NeoDesktop {
  /** The app's version (package.json). */
  readonly version: string
  // 'android': the Android app (android/), which injects the same contract.
  readonly platform: 'linux' | 'darwin' | 'win32' | 'android'
  /** Global push-to-talk: down true on press, false on release (or each toggle). Returns the unsubscribe. */
  onPushToTalk(cb: (down: boolean) => void): () => void
  /** Electron accelerator syntax ("F8", "CommandOrControl+Shift+T"); null turns it off. */
  setPushToTalkKey(accelerator: string | null): Promise<NeoDesktopPushToTalkResult>
  /** Unread count on the dock / taskbar / launcher; 0 clears it. */
  setBadge(count: number): void
  /** The tray icon and tooltip follow this. */
  setStatus(s: NeoDesktopStatus): void
  /** Back to the server picker. */
  switchServer(): void
  /**
   * Optional; only the Android app has it (the desktop app does not): cb runs
   * when the app goes to the background, and the page turns the camera off
   * (camera capture is foreground-only there). Returns the unsubscribe.
   */
  onBackground?(cb: () => void): () => void
}

declare global {
  interface Window {
    neoDesktop?: NeoDesktop
  }
}
