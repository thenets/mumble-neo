// The microphone information bar's state: which getUserMedia errors are which
// problem, and when the bar shows, what it says, and when it goes.

import { describe, expect, it } from 'vitest'
import { micBarText, micProblem } from './micModel'

describe('micProblem', () => {
  it.each([
    ['NotAllowedError', 'denied'],
    ['PermissionDeniedError', 'denied'],
    ['SecurityError', 'denied'],
    ['NotFoundError', 'no-device'],
    ['DevicesNotFoundError', 'no-device'],
    ['OverconstrainedError', 'no-device'],
    ['NotReadableError', 'in-use'],
    ['TrackStartError', 'in-use'],
    ['AbortError', 'in-use'],
    ['TypeError', 'other'],
  ] as const)('%s is %s', (name, problem) => {
    expect(micProblem({ name })).toBe(problem)
  })

  it('anything without a name is other', () => {
    expect(micProblem(null)).toBe('other')
    expect(micProblem('boom')).toBe('other')
  })
})

describe('micBarText', () => {
  it('shows nothing while the mic is open, off, or opening for the first time', () => {
    expect(micBarText({ state: 'open' })).toBeNull()
    expect(micBarText({ state: 'off' })).toBeNull()
    expect(micBarText({ state: 'opening' })).toBeNull()
    // Open again after a refusal: the bar goes.
    expect(micBarText({ state: 'open', problem: 'denied' })).toBeNull()
  })

  it('a refusal says the design’s sentence and how to fix it', () => {
    const t = micBarText({ state: 'failed', problem: 'denied', permission: 'prompt' })!
    expect(t.lead).toBe('The browser has not granted microphone access.')
    expect(t.help).toMatch(/Try again and allow it/)
    expect(t.help).toMatch(/still listen/)
    expect(t.busy).toBe(false)
  })

  it('a permission denied for good points at the site settings (address bar on desktop, site settings on a phone)', () => {
    expect(micBarText({ state: 'failed', problem: 'denied', permission: 'denied' })!.help).toMatch(/address bar/)
    expect(micBarText({ state: 'failed', problem: 'denied', permission: 'denied' }, { phone: true })!.help).toMatch(/site settings/)
  })

  it('no device and a device in use say so', () => {
    expect(micBarText({ state: 'failed', problem: 'no-device' })!.lead).toBe('No microphone was found.')
    expect(micBarText({ state: 'failed', problem: 'in-use' })!.lead).toMatch(/in use/)
    expect(micBarText({ state: 'failed', problem: 'other' })!.lead).toMatch(/could not be opened/)
  })

  it('a retry keeps the bar, busy, until it settles', () => {
    expect(micBarText({ state: 'opening', problem: 'denied' })!.busy).toBe(true)
  })
})
