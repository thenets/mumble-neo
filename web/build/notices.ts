// The third-party notices in the web client (docs/licensing.md). `make
// notices` writes licenses/server/THIRD_PARTY_NOTICES.txt from what the server
// binary and this bundle contain; this plugin
//
//   - emits it as THIRD_PARTY_NOTICES.txt beside index.html, so every server
//     serves it at /THIRD_PARTY_NOTICES.txt (Server info links to it), and
//     `vite dev` serves the same file at the same path;
//   - fails the build when the bundle holds an npm package the notices do not
//     list (the notices take the lockfile's production packages; a dev
//     dependency imported by app code would otherwise ship unlisted).
//
// Node's fs comes in through a minimal declaration (node-fs.d.ts): the build
// tooling has no @types/node (uiBuild.ts).

import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt'
/** Relative to this file: the notices of the server artefact, which embeds the web client. */
export const NOTICES_SOURCE = new URL('../../licenses/server/THIRD_PARTY_NOTICES.txt', import.meta.url)
const RUST_NOTICES = new URL('../../licenses/server/RUST_NOTICES.txt', import.meta.url)

/** The npm package a module id belongs to (the last node_modules segment), or null. */
export function packageOf(id: string): string | null {
  const p = id.replace(/\\/g, '/').split('?')[0] ?? ''
  const at = p.lastIndexOf('/node_modules/')
  if (at < 0) return null
  const rest = p.slice(at + '/node_modules/'.length).split('/')
  if (!rest[0]) return null
  return rest[0].startsWith('@') ? (rest[1] ? `${rest[0]}/${rest[1]}` : null) : rest[0]
}

/** The npm packages a notices file lists in its contents ("  [npm] name version: licence"). */
export function listedPackages(notices: string): Set<string> {
  return new Set([...notices.matchAll(/^ {2}\[npm\] (\S+) /gm)].map((m) => m[1] ?? ''))
}

/** The packages behind ids that the notices do not list, sorted. */
export function unlistedPackages(ids: Iterable<string>, notices: string): string[] {
  const listed = listedPackages(notices)
  const out = new Set<string>()
  for (const id of ids) {
    const p = packageOf(id)
    if (p && !listed.has(p)) out.add(p)
  }
  return [...out].sort()
}

function readNotices(source: URL): string {
  try {
    return readFileSync(source, 'utf8')
  } catch {
    throw new Error(`notices: ${source.pathname} is missing: run make notices (docs/licensing.md)`)
  }
}

/** emit: false checks only (for the worker bundles, which share the page's file). */
export function noticesPlugin({ source = NOTICES_SOURCE, emit = true }: { source?: URL; emit?: boolean } = {}): Plugin {
  const contents = () => source === NOTICES_SOURCE
    ? `${readNotices(source)}\n${readNotices(RUST_NOTICES)}`
    : readNotices(source)
  return {
    name: 'neo-notices',
    configureServer(server) {
      if (!emit) return
      server.middlewares.use(`/${NOTICES_FILE}`, (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end(contents())
      })
    },
    generateBundle() {
      // Only a build has a bundle; `vite dev` never calls this.
      const notices = contents()
      const missing = unlistedPackages(this.getModuleIds(), notices)
      if (missing.length) {
        this.error(`notices: the bundle contains npm packages ${source.pathname} does not list: ${missing.join(', ')}. A package the app imports belongs in "dependencies" (web/package.json); then run make notices.`)
      }
      if (emit) this.emitFile({ type: 'asset', fileName: NOTICES_FILE, source: notices })
    },
  }
}
