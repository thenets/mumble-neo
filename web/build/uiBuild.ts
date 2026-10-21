// The UI build id: a short hash over everything a production build emits, so
// a page can tell whether the server it talks to now serves a different
// client (web/src/update/). Written twice:
//
//   index.html     <meta name="neo-ui-build" content="<id>">  (what the page is)
//   ui-build.json  {"id": "<id>"}                              (what the server
//                  reads at startup and publishes as /api/v1/info "ui")
//
// The id hashes every emitted file except source maps and the html itself
// (name and content), plus index.html before the meta tag goes in, so two
// builds of the same source get the same id and any code, style or asset
// change gives a new one. `vite dev` writes nothing: no meta, no update checks.
//
// Runs in Node at build time but uses Web Crypto only (globalThis.crypto,
// Node 19+), so the build tooling needs no @types/node.

import type { Plugin } from 'vite'

export const UI_BUILD_META = 'neo-ui-build'
export const UI_BUILD_FILE = 'ui-build.json'
/** Hex characters kept from the SHA-256. */
export const UI_BUILD_LENGTH = 12

export interface BuildEntry {
  fileName: string
  content: string | Uint8Array
}

const enc = new TextEncoder()

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data
  const d = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Whether a file takes part in the id (maps and the html carrying it do not). */
export function hashedFile(fileName: string): boolean {
  return !fileName.endsWith('.map') && !fileName.endsWith('.html') && fileName !== UI_BUILD_FILE
}

/** The id over entries, independent of their order. */
export async function computeUiBuildId(entries: readonly BuildEntry[]): Promise<string> {
  const lines: string[] = []
  for (const e of [...entries].sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0))) {
    lines.push(`${e.fileName}\0${await sha256Hex(e.content)}\n`)
  }
  return (await sha256Hex(lines.join(''))).slice(0, UI_BUILD_LENGTH)
}

/** index.html with the meta tag (replacing an earlier one), after <meta charset> or else first in <head>. */
export function injectUiBuildMeta(html: string, id: string): string {
  const tag = `<meta name="${UI_BUILD_META}" content="${id}" />`
  const existing = new RegExp(`<meta\\s+name="${UI_BUILD_META}"[^>]*>`)
  if (existing.test(html)) return html.replace(existing, tag)
  const head = /<meta\s+charset[^>]*>/i.exec(html) ?? /<head[^>]*>/i.exec(html)
  if (!head) throw new Error('uiBuild: index.html has no <head>')
  const at = head.index + head[0].length
  return `${html.slice(0, at)}\n    ${tag}${html.slice(at)}`
}

/** Minimal shape of a Rollup output bundle entry. */
type OutputEntry = { type: 'asset'; fileName: string; source: string | Uint8Array } | { type: 'chunk'; fileName: string; code: string }

export function uiBuildPlugin(): Plugin {
  return {
    name: 'neo-ui-build',
    apply: 'build',
    enforce: 'post',
    async generateBundle(_options, bundle) {
      const out = bundle as unknown as Record<string, OutputEntry>
      const html = Object.values(out).filter((e): e is Extract<OutputEntry, { type: 'asset' }> => e.type === 'asset' && e.fileName.endsWith('.html'))
      const entries: BuildEntry[] = []
      for (const e of Object.values(out)) {
        if (e.type === 'chunk' && hashedFile(e.fileName)) entries.push({ fileName: e.fileName, content: e.code })
        else if (e.type === 'asset' && hashedFile(e.fileName)) entries.push({ fileName: e.fileName, content: e.source })
      }
      for (const h of html) entries.push({ fileName: h.fileName, content: h.source })
      const id = await computeUiBuildId(entries)
      for (const h of html) {
        if (h.fileName !== 'index.html') continue
        h.source = injectUiBuildMeta(typeof h.source === 'string' ? h.source : new TextDecoder().decode(h.source), id)
      }
      this.emitFile({ type: 'asset', fileName: UI_BUILD_FILE, source: `${JSON.stringify({ id })}\n` })
    },
  }
}
