// The smoke suite (desktop/test) drives the app through Playwright, which
// cannot click a native dialog. With MUMBLE_NEO_DESKTOP_TEST=1 the app
// records what it would have shown in globalThis.__neoTest (read with
// electronApp.evaluate) instead of blocking on it, and answers the
// certificate question with MUMBLE_NEO_DESKTOP_TEST_TOFU (accept | reject).
// Neither variable means anything in normal use.
//
// Test mode trusts any self-signed certificate without asking, so a released
// build must not be talked into it by an environment variable: it is on only
// when the app runs from source (not app.isPackaged, as the smoke suite runs
// it), or in a package built for testing with MUMBLE_NEO_DESKTOP_TEST_BUILD=1
// (scripts/build.mjs turns that into __NEO_TEST_BUILD__; release CI never
// sets it). Every caller (certs.ts, main.ts, share.ts) reads TEST from here.
// The Tauri shell does the same with debug builds (desktop-tauri/src/trust.rs).

import { app } from 'electron'

declare const __NEO_TEST_BUILD__: boolean

export const TEST = process.env.MUMBLE_NEO_DESKTOP_TEST === '1' && (!app.isPackaged || __NEO_TEST_BUILD__)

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
