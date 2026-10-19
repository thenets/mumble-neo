// A sanitised Markdown subset for comments, channel descriptions, the welcome
// text and (later) chat. Shared: ChatPanel may import { Markdown } from here.
//
// Supported: **bold** / __bold__, *italic* / _italic_, ~~strike~~, `code`,
// ``` fenced code ```, [text](url), bare http(s) URLs, \-escapes, line
// breaks and blank-line paragraphs. Everything else is literal text.
//
// Safety: the source is parsed into a small tree and rendered as React
// elements, so text is always escaped by React and no HTML from the source
// ever reaches the DOM (no innerHTML anywhere). Link targets must parse as
// absolute http:, https: or mailto: URLs; anything else renders as plain text.
// Links open in a new tab with rel="noopener noreferrer nofollow".

import { Fragment, type ReactNode } from 'react'

export type MdInline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'br' }
  | { t: 'strong' | 'em' | 'del'; c: MdInline[] }
  | { t: 'link'; href: string; c: MdInline[] }

export type MdBlock = { t: 'p'; c: MdInline[] } | { t: 'pre'; v: string }

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const MAX_DEPTH = 8
const ESCAPABLE = '\\`*_~[]()#+-.!>'

/** The URL to link to, or null when it is not an absolute http(s)/mailto URL. */
export function safeHref(raw: string): string | null {
  const s = raw.trim()
  // Control characters and whitespace inside a URL are never legitimate here,
  // and the URL parser silently strips some of them ("java\tscript:").
  // eslint-disable-next-line no-control-regex
  if (!s || /[\u0000- \u007f-\u009f]/.test(s)) return null
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (!SAFE_PROTOCOLS.has(u.protocol)) return null
  return u.href
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch)
}

function pushText(out: MdInline[], v: string) {
  if (!v) return
  const last = out[out.length - 1]
  if (last && last.t === 'text') last.v += v
  else out.push({ t: 'text', v })
}

/** Find a closing delimiter for an emphasis run starting at `from`. */
function findClose(src: string, delim: string, from: number): number {
  let i = from
  while (i < src.length) {
    const j = src.indexOf(delim, i)
    if (j < 0) return -1
    if (src[j - 1] === '\\') {
      i = j + 1
      continue
    }
    const before = src[j - 1]
    // In a longer run ("***" closing "**"), the closer is the run's tail, so
    // "**a *b***" closes the inner emphasis first.
    let k = j
    while (src[k + delim.length] === delim[0]) k++
    const after = src[k + delim.length]
    // A closer is not preceded by whitespace, and a single-character or
    // underscore closer must not sit inside a word (snake_case stays literal).
    if (j > from && before !== undefined && !/\s/.test(before) && !((delim.length === 1 || delim[0] === '_') && isWordChar(after))) return k
    i = j + 1
  }
  return -1
}

function parseLinkTail(src: string, i: number): { text: string; url: string; end: number } | null {
  // src[i] === '['
  let depth = 0
  let j = i
  for (; j < src.length; j++) {
    const ch = src[j]
    if (ch === '\\') {
      j++
      continue
    }
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) break
    } else if (ch === '\n' && src[j + 1] === '\n') return null
  }
  if (j >= src.length || src[j + 1] !== '(') return null
  const close = src.indexOf(')', j + 2)
  if (close < 0) return null
  const url = src.slice(j + 2, close)
  if (/\s/.test(url.trim()) || url.includes('\n')) return null
  return { text: src.slice(i + 1, j), url, end: close + 1 }
}

const AUTOLINK = /^https?:\/\/[^\s<>"'`]+/i

export function parseInline(src: string, depth = 0, inLink = false): MdInline[] {
  const out: MdInline[] = []
  if (depth > MAX_DEPTH) {
    pushText(out, src)
    return out
  }
  let i = 0
  let text = ''
  const flush = () => {
    pushText(out, text)
    text = ''
  }
  while (i < src.length) {
    const ch = src[i]!
    const next = src[i + 1]
    if (ch === '\\' && next !== undefined && ESCAPABLE.includes(next)) {
      text += next
      i += 2
      continue
    }
    if (ch === '\n') {
      flush()
      out.push({ t: 'br' })
      i++
      continue
    }
    if (ch === '`') {
      const j = src.indexOf('`', i + 1)
      if (j > i + 1) {
        flush()
        out.push({ t: 'code', v: src.slice(i + 1, j) })
        i = j + 1
        continue
      }
    }
    if ((ch === '*' || ch === '_' || ch === '~') && next === ch) {
      const delim = ch + ch
      const leftOk = ch !== '_' || !isWordChar(src[i - 1])
      const inner0 = src[i + 2]
      if (leftOk && inner0 !== undefined && !/\s/.test(inner0)) {
        const j = findClose(src, delim, i + 2)
        if (j > i + 2) {
          flush()
          const kind = ch === '~' ? 'del' : 'strong'
          out.push({ t: kind, c: parseInline(src.slice(i + 2, j), depth + 1, inLink) })
          i = j + 2
          continue
        }
      }
    }
    if ((ch === '*' || ch === '_') && next !== ch) {
      const leftOk = ch !== '_' || !isWordChar(src[i - 1])
      if (leftOk && next !== undefined && !/\s/.test(next)) {
        const j = findClose(src, ch, i + 1)
        if (j > i + 1 && src[j + 1] !== ch) {
          flush()
          out.push({ t: 'em', c: parseInline(src.slice(i + 1, j), depth + 1, inLink) })
          i = j + 1
          continue
        }
      }
    }
    if (ch === '[' && !inLink) {
      const link = parseLinkTail(src, i)
      if (link) {
        flush()
        const children = parseInline(link.text, depth + 1, true)
        const href = safeHref(link.url)
        if (href) out.push({ t: 'link', href, c: children })
        else for (const c of children) c.t === 'text' ? pushText(out, c.v) : out.push(c)
        i = link.end
        continue
      }
    }
    if ((ch === 'h' || ch === 'H') && !inLink && !isWordChar(src[i - 1])) {
      const m = AUTOLINK.exec(src.slice(i, i + 2048))
      if (m) {
        let url = m[0]
        // Trailing punctuation belongs to the sentence, not the URL.
        while (/[.,;:!?)\]}*_~]$/.test(url)) url = url.slice(0, -1)
        const href = safeHref(url)
        if (href) {
          flush()
          out.push({ t: 'link', href, c: [{ t: 'text', v: url }] })
          i += url.length
          continue
        }
      }
    }
    text += ch
    i++
  }
  flush()
  return out
}

/** Parse the subset into blocks (paragraphs and fenced code). */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let para: string[] = []
  const endPara = () => {
    const text = para.join('\n').replace(/^\n+|\n+$/g, '')
    if (text.trim()) blocks.push({ t: 'p', c: parseInline(text) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*```/.test(line)) {
      const end = lines.findIndex((l, k) => k > i && /^\s*```\s*$/.test(l))
      if (end > i) {
        endPara()
        blocks.push({ t: 'pre', v: lines.slice(i + 1, end).join('\n') })
        i = end
        continue
      }
    }
    if (!line.trim()) {
      endPara()
      continue
    }
    para.push(line)
  }
  endPara()
  return blocks
}

function renderInline(nodes: MdInline[], key = ''): ReactNode[] {
  return nodes.map((n, i) => {
    const k = `${key}${i}`
    switch (n.t) {
      case 'text':
        return <Fragment key={k}>{n.v}</Fragment>
      case 'code':
        return <code key={k}>{n.v}</code>
      case 'br':
        return <br key={k} />
      case 'strong':
        return <strong key={k}>{renderInline(n.c, k + '.')}</strong>
      case 'em':
        return <em key={k}>{renderInline(n.c, k + '.')}</em>
      case 'del':
        return <del key={k}>{renderInline(n.c, k + '.')}</del>
      case 'link':
        return (
          <a key={k} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {renderInline(n.c, k + '.')}
          </a>
        )
    }
  })
}

/** Render Markdown-subset text as React nodes (no wrapper). */
export function renderMarkdown(src: string): ReactNode[] {
  return parseMarkdown(src).map((b, i) =>
    b.t === 'pre' ? (
      <pre key={i}>
        <code>{b.v}</code>
      </pre>
    ) : (
      <p key={i}>{renderInline(b.c, `${i}.`)}</p>
    ),
  )
}

/** Plain text of the subset (for previews, titles and notifications). */
export function markdownToText(src: string): string {
  const walk = (ns: MdInline[]): string =>
    ns.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'br' ? '\n' : walk(n.c))).join('')
  return parseMarkdown(src)
    .map((b) => (b.t === 'pre' ? b.v : walk(b.c)))
    .join('\n\n')
}

export interface MarkdownProps {
  text: string
  className?: string
  /** Render a single paragraph's content inline in a <span> (chat lines). */
  inline?: boolean
}

export function Markdown({ text, className, inline }: MarkdownProps) {
  if (inline) {
    return <span className={className ? `md ${className}` : 'md'}>{renderInline(parseInline(text))}</span>
  }
  return <div className={className ? `md ${className}` : 'md'}>{renderMarkdown(text)}</div>
}
