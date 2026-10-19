// Wave 2 (agent 10: UI core) owns this file.
//
// The Markdown subset chat lines, comments and channel descriptions use,
// parsed to a small tree that <Markdown/> renders as React elements. There is
// no HTML path at all: "<b>" stays the four characters it is, and only
// http(s) and mailto links survive. That is the sanitiser: nothing is ever
// handed to innerHTML.
//
// Blocks: paragraphs, ``` fenced code ```, > quotes, - / * / 1. lists.
// Inline: **bold**, *italic* / _italic_, ~~strike~~, `code`, [text](url),
// bare http(s) URLs, and line breaks.

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'strong' | 'em' | 'del'; children: Inline[] }
  | { t: 'code'; text: string }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'br' }

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'pre'; text: string }
  | { t: 'quote'; children: Block[] }
  | { t: 'list'; ordered: boolean; items: Inline[][] }

const MAX_DEPTH = 6

/** Returns the URL if it is safe to link to, else null. */
export function safeHref(raw: string): string | null {
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.href : null
  } catch {
    return null
  }
}

const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*(?=\S)([\s\S]*?\S)\*|\b_(?=\S)([\s\S]*?\S)_\b|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>]*[^\s<>.,:;"')\]!?])|\n/g

export function parseInline(src: string, depth = 0): Inline[] {
  if (depth > MAX_DEPTH) return [{ t: 'text', text: src }]
  const out: Inline[] = []
  const text = (s: string) => {
    if (!s) return
    const last = out[out.length - 1]
    if (last?.t === 'text') last.text += s
    else out.push({ t: 'text', text: s })
  }
  let at = 0
  INLINE.lastIndex = 0
  const re = new RegExp(INLINE.source, 'g')
  for (let m = re.exec(src); m; m = re.exec(src)) {
    text(src.slice(at, m.index))
    at = m.index + m[0].length
    if (m[1] !== undefined) out.push({ t: 'code', text: m[2]!.replace(/^ (.*) $/, '$1') })
    else if (m[3] !== undefined || m[4] !== undefined) out.push({ t: 'strong', children: parseInline(m[3] ?? m[4]!, depth + 1) })
    else if (m[5] !== undefined) out.push({ t: 'del', children: parseInline(m[5], depth + 1) })
    else if (m[6] !== undefined || m[7] !== undefined) out.push({ t: 'em', children: parseInline(m[6] ?? m[7]!, depth + 1) })
    else if (m[8] !== undefined) {
      const href = safeHref(m[9]!)
      if (href) out.push({ t: 'link', href, children: parseInline(m[8], depth + 1) })
      else text(m[0])
    } else if (m[10] !== undefined) {
      const href = safeHref(m[10])
      if (href) out.push({ t: 'link', href, children: [{ t: 'text', text: m[10] }] })
      else text(m[0])
    } else out.push({ t: 'br' })
  }
  text(src.slice(at))
  return out
}

const LIST_ITEM = /^\s{0,3}(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/

export function parseMarkdown(src: string, depth = 0): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', children: parseInline(para.join('\n'), depth) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s{0,3}```/.test(line)) {
      flush()
      const body: string[] = []
      for (i++; i < lines.length && !/^\s{0,3}```\s*$/.test(lines[i]!); i++) body.push(lines[i]!)
      blocks.push({ t: 'pre', text: body.join('\n') })
      continue
    }
    if (/^\s{0,3}>/.test(line) && depth < MAX_DEPTH) {
      flush()
      const body: string[] = []
      for (; i < lines.length && /^\s{0,3}>/.test(lines[i]!); i++) body.push(lines[i]!.replace(/^\s{0,3}> ?/, ''))
      i--
      blocks.push({ t: 'quote', children: parseMarkdown(body.join('\n'), depth + 1) })
      continue
    }
    const item = LIST_ITEM.exec(line)
    if (item) {
      flush()
      const ordered = item[2] !== undefined
      const items: Inline[][] = []
      for (; i < lines.length; i++) {
        const m = LIST_ITEM.exec(lines[i]!)
        if (!m || (m[2] !== undefined) !== ordered) break
        items.push(parseInline(m[3]!, depth))
      }
      i--
      blocks.push({ t: 'list', ordered, items })
      continue
    }
    if (!line.trim()) flush()
    else para.push(line)
  }
  flush()
  return blocks
}

/** Plain text of a message (notifications, titles). */
export function plainText(src: string): string {
  const walk = (n: Inline[]): string =>
    n.map((x) => (x.t === 'text' || x.t === 'code' ? x.text : x.t === 'br' ? ' ' : walk(x.children))).join('')
  return parseMarkdown(src)
    .map((b) => (b.t === 'p' ? walk(b.children) : b.t === 'pre' ? b.text : b.t === 'list' ? b.items.map(walk).join(' ') : ''))
    .join(' ')
}
