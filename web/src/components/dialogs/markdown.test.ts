import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown, markdownToText, parseInline, parseMarkdown, safeHref } from './markdown'

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }))

describe('safeHref', () => {
  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
    ['http://example.com', 'http://example.com/'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
    ['HTTPS://EXAMPLE.COM', 'https://example.com/'],
  ])('allows %s', (input, out) => expect(safeHref(input)).toBe(out))

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0000javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'file:///etc/passwd',
    '//evil.example/x',
    '/relative/path',
    '#anchor',
    'blob:https://example.com/uuid',
    'https://exa mple.com',
    '',
  ])('rejects %j', (input) => expect(safeHref(input)).toBeNull())
})

describe('Markdown rendering never emits markup from the source', () => {
  const vectors = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '"><svg onload=alert(1)>',
    '<iframe src="https://evil.example"></iframe>',
    '**<b>bold</b>**',
    '`<script>`',
    '```\n<script>alert(1)</script>\n```',
    '[<img src=x onerror=alert(1)>](https://ok.example)',
    '[x](https://ok.example"onmouseover="alert(1))',
    "[x](https://ok.example'onmouseover='alert(1))",
    '<style>body{display:none}</style>',
    '&lt;script&gt;',
  ]
  it.each(vectors)('escapes %j', (v) => {
    const out = html(v)
    expect(out).not.toMatch(/<(script|img|svg|iframe|style|b)[\s>]/i)
    // No real tag carries an event handler (escaped text may mention one).
    expect(out).not.toMatch(/<[^>]*\son\w+=/i)
    expect(out).not.toMatch(/href="(?!https?:|mailto:)/i)
    // Every tag in the output is one the renderer itself produces.
    for (const m of out.matchAll(/<\/?([a-z0-9]+)/gi)) expect(['div', 'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'a']).toContain(m[1])
  })

  it.each([
    ['[click](javascript:alert(1))', 'click'],
    ['[click](JAVASCRIPT:alert(1))', 'click'],
    ['[click](data:text/html,hi)', 'click'],
    ['[click](vbscript:x)', 'click'],
  ])('drops the link but keeps the text for %j', (src, text) => {
    const out = html(src)
    expect(out).not.toContain('<a')
    expect(out).toContain(text)
  })

  it('a link attribute cannot break out of href', () => {
    const out = html('[x](https://ok.example/"onclick="alert(1))')
    // Either the link is refused or the quote is percent-encoded.
    expect(out).not.toMatch(/"\s*onclick=/)
  })

  it('links open safely in a new tab', () => {
    const out = html('see [docs](https://example.com/docs)')
    expect(out).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer nofollow">docs</a>')
  })

  it('escapes HTML entities in text', () => {
    expect(html('a < b && c > d')).toBe('<div class="md"><p>a &lt; b &amp;&amp; c &gt; d</p></div>')
  })
})

describe('Markdown subset', () => {
  it('bold, italic, strike, code', () => {
    expect(html('**b** *i* _j_ ~~s~~ `c`')).toBe('<div class="md"><p><strong>b</strong> <em>i</em> <em>j</em> <del>s</del> <code>c</code></p></div>')
  })

  it('nests emphasis', () => {
    expect(html('**bold *and italic***')).toContain('<strong>bold <em>and italic</em></strong>')
    expect(html('*a **b***')).toContain('<em>a <strong>b</strong></em>')
  })

  it('keeps snake_case and lone stars literal', () => {
    expect(html('snake_case_name and 2 * 3 * 4')).toBe('<div class="md"><p>snake_case_name and 2 * 3 * 4</p></div>')
  })

  it('backslash escapes', () => {
    expect(html('\\*not italic\\*')).toBe('<div class="md"><p>*not italic*</p></div>')
  })

  it('autolinks bare URLs without trailing punctuation', () => {
    const out = html('go to https://example.com/x.')
    expect(out).toContain('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer nofollow">https://example.com/x</a>.')
  })

  it('line breaks and paragraphs', () => {
    expect(html('a\nb\n\nc')).toBe('<div class="md"><p>a<br/>b</p><p>c</p></div>')
  })

  it('fenced code is verbatim', () => {
    expect(parseMarkdown('```\n**x**\n```')).toEqual([{ t: 'pre', v: '**x**' }])
  })

  it('does not nest links', () => {
    const nodes = parseInline('[a [b](https://b.example)](https://a.example)')
    const links = JSON.stringify(nodes).match(/"t":"link"/g) ?? []
    expect(links.length).toBeLessThanOrEqual(1)
  })

  it('survives pathological input quickly', () => {
    const t0 = Date.now()
    html('*'.repeat(5000) + '_'.repeat(5000) + '['.repeat(2000) + '`'.repeat(1000))
    html('**a '.repeat(2000))
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  // A hostile server or user sends up to the message limit; parsing must stay
  // linear in it, never quadratic. Linear takes a few tens of ms here and
  // quadratic many seconds, so the budget sits far from both: a tighter one
  // failed on a loaded CI runner (109 ms against 100).
  it.each([
    ['unclosed strong', '**a '],
    ['unclosed underscore strong', '__a '],
    ['unclosed em', '*a '],
    ['star run', '*'],
    ['underscore run', '_'],
    ['open brackets', '['],
    ['unclosed link destinations', '[a]('],
    ['spaced link destinations', '[a]( x '],
    ['nested destinations', '[a](x'],
    ['unclosed fences', '```x\n'],
    ['mixed emphasis', '**_~~*a '],
    ['autolink starts', 'h '],
    ['autolink punctuation', 'http://' + ')'.repeat(60) + ' '],
    ['code ticks', '`a``'],
    ['escapes', '\\*\\[ '],
  ])('parses 128 KB of %s in under 1 s', (_name, unit) => {
    const src = unit.repeat(Math.ceil((128 * 1024) / unit.length)).slice(0, 128 * 1024)
    parseMarkdown(src.slice(0, 1024)) // warm up
    const t0 = performance.now()
    parseMarkdown(src)
    parseInline(src)
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('plain text extraction', () => {
    expect(markdownToText('**Hi** [there](https://x.example)\n\n`c`')).toBe('Hi there\n\nc')
  })

  it('quotes and lists', () => {
    const out = parseMarkdown('hello\nworld\n\n```\n**raw**\n```\n> quoted\n- one\n- two\n1. first')
    expect(out.map((b) => b.t)).toEqual(['p', 'pre', 'quote', 'list', 'list'])
    expect(out[3]).toMatchObject({ ordered: false, items: [[{ t: 'text', v: 'one' }], [{ t: 'text', v: 'two' }]] })
    expect(out[4]).toMatchObject({ ordered: true })
    expect(html('> **q**\n- a\n- b')).toBe('<div class="md"><blockquote><p><strong>q</strong></p></blockquote><ul><li>a</li><li>b</li></ul></div>')
  })

  it('bounds quote nesting depth', () => {
    expect(() => parseMarkdown('>'.repeat(50) + ' x')).not.toThrow()
  })

  it('tags inside quotes and list items stay text', () => {
    const out = html('> <img src=x onerror=alert(1)>\n- <script>alert(1)</script>\n1. [x](javascript:alert(1))')
    expect(out).not.toMatch(/<(script|img)[\s>]/i)
    expect(out).not.toContain('<a')
    for (const m of out.matchAll(/<\/?([a-z0-9]+)/gi)) expect(['div', 'p', 'br', 'blockquote', 'ul', 'ol', 'li']).toContain(m[1])
  })

  it('plain text of quotes and lists', () => {
    expect(markdownToText('> **Welcome** to [the](https://x.y) _server_\n- a')).toBe('Welcome to the server\n\na')
  })
})
