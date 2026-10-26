/**
 * Run independent parts of a browser suite side by side.
 *
 * A part is an async function that opens its own browser context (its own
 * page, storage and, for the lab suites, its own fake engine) and shares
 * nothing with the others but the browser process. Each part's console.log
 * output is held and printed in order once every part is done, so a run
 * reads the same as when the parts ran one after another. If a part throws,
 * the others still finish, then the first error is rethrown.
 *
 * Avoid it for parts that use something the browser shares between
 * contexts: the system clipboard, or anything on the server.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const held = new AsyncLocalStorage()
const print = console.log.bind(console)
console.log = (...a) => {
  const lines = held.getStore()
  if (lines) lines.push(a)
  else print(...a)
}

/** @param {...() => Promise<unknown>} parts */
export async function concurrently(...parts) {
  const outs = parts.map(() => [])
  const results = await Promise.allSettled(parts.map((part, i) => held.run(outs[i], part)))
  for (const lines of outs) for (const a of lines) print(...a)
  const failed = results.find((r) => r.status === 'rejected')
  if (failed) throw failed.reason
}
