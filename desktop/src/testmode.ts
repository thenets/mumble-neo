// The smoke suite (desktop/test) drives the app through Playwright, which
// cannot click a native dialog. With MUMBLE_NEO_DESKTOP_TEST=1 the app
// records what it would have shown in globalThis.__neoTest (read with
// electronApp.evaluate) instead of blocking on it, and answers the
// certificate question with MUMBLE_NEO_DESKTOP_TEST_TOFU (accept | reject).
// Neither variable means anything in normal use.

export const TEST = process.env.MUMBLE_NEO_DESKTOP_TEST === '1'

export interface TestEvent {
  kind: string
  [k: string]: unknown
}

const events: TestEvent[] = []
if (TEST) (globalThis as { __neoTest?: unknown }).__neoTest = { events }

export function record(e: TestEvent): void {
  if (TEST) events.push({ ...e, at: Date.now() })
}

/** The test's answer to the trust-on-first-use question, or null outside the tests. */
export function testTofuAnswer(): boolean | null {
  if (!TEST) return null
  return process.env.MUMBLE_NEO_DESKTOP_TEST_TOFU !== 'reject'
}
