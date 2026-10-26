// Full screen on a phone turns it to the orientation that shows the picture
// bigger: a wide share on a phone held upright goes landscape, a tall one on a
// phone held sideways goes portrait (screen.orientation.lock). Leaving full
// screen unlocks it again.
//
// Only some browsers can lock: Chrome on Android, in full screen. Desktop
// browsers reject the lock and iOS Safari has none, so every call here is
// feature-detected and its failure swallowed.

export type Orientation = 'landscape' | 'portrait'

/** The parts of ScreenOrientation used here; either may be missing. */
export interface OrientationLock {
  lock?: (o: Orientation) => Promise<void>
  unlock?: () => void
}

/**
 * The orientation to lock to for a `width`×`height` picture while the phone is
 * in `current`, or null to leave it alone: the picture already fits, is
 * square, or its size is not known yet.
 */
export function fullscreenOrientation(width: number, height: number, current: Orientation): Orientation | null {
  if (!(width > 0) || !(height > 0) || width === height) return null
  const want: Orientation = width > height ? 'landscape' : 'portrait'
  return want === current ? null : want
}

/** The page's orientation now, from the viewport's shape. */
export function viewportOrientation(): Orientation {
  return window.innerWidth > window.innerHeight ? 'landscape' : 'portrait'
}

function screenOrientation(): OrientationLock | undefined {
  return typeof screen === 'undefined' ? undefined : (screen.orientation as unknown as OrientationLock | undefined)
}

/** Lock to `o`; true when the browser took it. Never throws or rejects. */
export async function lockOrientation(o: Orientation, so: OrientationLock | undefined = screenOrientation()): Promise<boolean> {
  if (typeof so?.lock !== 'function') return false
  try {
    await so.lock(o)
    return true
  } catch {
    return false
  }
}

/** Let the phone rotate freely again. Never throws. */
export function unlockOrientation(so: OrientationLock | undefined = screenOrientation()): void {
  if (typeof so?.unlock !== 'function') return
  try {
    so.unlock()
  } catch {
    // Not locked, or not supported: nothing to undo.
  }
}
