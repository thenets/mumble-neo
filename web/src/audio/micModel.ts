// The microphone's failures, in words: which getUserMedia error is which
// problem (refused, no device, in use), and what the information bar above
// the conversation says about it (MicBar.tsx). Pure, so it is unit-tested.

import type { MicProblem, MicStatus } from '../contracts/engine'

/** getUserMedia's rejection, classified. Old Chrome and Firefox names included. */
export function micProblem(e: unknown): MicProblem {
  const name = (e as { name?: unknown } | null)?.name
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'denied'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'no-device'
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'in-use'
    default:
      return 'other'
  }
}

/** What the bar shows: the lead sentence (the design's wording), how to fix it, and whether Try again is busy. */
export interface MicBarText {
  lead: string
  help: string
  /** A retry is under way (Try again shows it and is off). */
  busy: boolean
}

const LISTEN = 'You can still listen and chat.'

/**
 * The bar for this microphone status, or null when there is nothing to say
 * (the mic is open, opening for the first time, or off). A retry keeps the
 * bar (busy) until it either opens the mic or fails again.
 */
export function micBarText(s: MicStatus, o: { phone?: boolean } = {}): MicBarText | null {
  if (s.state === 'open' || s.state === 'off' || !s.problem) return null
  if (s.state !== 'failed' && s.state !== 'opening') return null
  const busy = s.state === 'opening'
  switch (s.problem) {
    case 'denied': {
      const lead = 'The browser has not granted microphone access.'
      // Refused for good: the browser will not ask again until the site's permission changes.
      if (s.permission === 'denied') {
        const where = o.phone ? 'in the browser’s site settings' : 'with the icon at the left of the address bar'
        return { lead, help: `Allow the microphone for this site ${where}, then choose Try again. ${LISTEN}`, busy }
      }
      return { lead, help: `Choose Try again and allow it when the browser asks. ${LISTEN}`, busy }
    }
    case 'no-device':
      return { lead: 'No microphone was found.', help: `Connect one, or pick another in Settings › Voice, then choose Try again. ${LISTEN}`, busy }
    case 'in-use':
      return { lead: 'The microphone is in use by another app.', help: `Close the app that holds it, then choose Try again. ${LISTEN}`, busy }
    default:
      return { lead: 'The microphone could not be opened.', help: `Choose Try again, or pick another in Settings › Voice. ${LISTEN}`, busy }
  }
}
