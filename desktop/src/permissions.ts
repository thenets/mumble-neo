// Which web permissions the server's page gets (main.ts installs the session
// handlers). Plain functions, no Electron, so test/permissions.test.mjs can
// check them without launching the app.
//
// The web client needs the microphone and the camera ('media': Electron
// asks once per getUserMedia, with details.mediaTypes 'audio' and/or
// 'video', and the check handler answers enumerateDevices' labels for both),
// notifications, the clipboard (copy, paste pictures), fullscreen (the
// screen viewer, the photo viewer), screen capture (getDisplayMedia, then
// share.ts picks the source), the speaker choice (setSinkId) and persistent
// storage (its identity key). Nothing else, and only for the chosen server.
//
// Switching devices during a call goes through here every time: a new
// microphone is a new getUserMedia ('media' request), the device lists need
// the 'media' check (without it the labels and device ids are empty), and a
// chosen speaker needs 'speaker-selection'. The answers hold no state, so the
// tenth switch is answered as the first.

export const GRANT: ReadonlySet<string> = new Set<string>([
  'media',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'display-capture',
  'speaker-selection',
  'persistent-storage',
])

/** Whether url (a URL or an origin) is on origin o. */
export function sameOrigin(url: string, o: string): boolean {
  try {
    return new URL(url).origin === o
  } catch {
    return false
  }
}

/** Whether the page at requesting (a URL or an origin) may have permission, chosen being the server's origin (null: none, the picker shows). */
export function allowPermission(permission: string, requesting: string, chosen: string | null): boolean {
  if (!chosen || !GRANT.has(permission)) return false
  return requesting === chosen || sameOrigin(requesting, chosen)
}
