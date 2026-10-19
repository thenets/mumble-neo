import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown, plainText, safeHref } from './markdown'

describe('markdown subset', () => {
  it('parses emphasis, code and links', () => {
    expect(parseInline('**bold** and *it* and `x<y`')).toEqual([
      { t: 'strong', children: [{ t: 'text', text: 'bold' }] },
      { t: 'text', text: ' and ' },
      { t: 'em', children: [{ t: 'text', text: 'it' }] },
      { t: 'text', text: ' and ' },
      { t: 'code', text: 'x<y' },
    ])
    expect(parseInline('[docs](https://example.com/a)')).toEqual([
      { t: 'link', href: 'https://example.com/a', children: [{ t: 'text', text: 'docs' }] },
    ])
  })

  it('never produces HTML: tags stay text', () => {
    const out = parseMarkdown('<img src=x onerror=alert(1)> <b>hi</b>')
    expect(out).toEqual([{ t: 'p', children: [{ t: 'text', text: '<img src=x onerror=alert(1)> <b>hi</b>' }] }])
  })

  it('only links http(s) and mailto', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('data:text/html,x')).toBeNull()
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c')
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ t: 'text', text: '[x](javascript:alert(1))' }])
  })

  it('autolinks bare URLs without trailing punctuation', () => {
    const out = parseInline('see https://a.example/x.')
    expect(out[1]).toEqual({ t: 'link', href: 'https://a.example/x', children: [{ t: 'text', text: 'https://a.example/x' }] })
    expect(out[2]).toEqual({ t: 'text', text: '.' })
  })

  it('does not italicise snake_case', () => {
    expect(parseInline('a_b_c')).toEqual([{ t: 'text', text: 'a_b_c' }])
  })

  it('parses blocks: code fences, quotes, lists, paragraphs', () => {
    const out = parseMarkdown('hello\nworld\n\n```\n**raw**\n```\n> quoted\n- one\n- two\n1. first')
    expect(out.map((b) => b.t)).toEqual(['p', 'pre', 'quote', 'list', 'list'])
    expect(out[0]).toEqual({ t: 'p', children: [{ t: 'text', text: 'hello' }, { t: 'br' }, { t: 'text', text: 'world' }] })
    expect(out[1]).toEqual({ t: 'pre', text: '**raw**' })
    expect(out[3]).toMatchObject({ ordered: false, items: [[{ t: 'text', text: 'one' }], [{ t: 'text', text: 'two' }]] })
    expect(out[4]).toMatchObject({ ordered: true })
  })

  it('bounds nesting depth', () => {
    const deep = '>'.repeat(50) + ' x'
    expect(() => parseMarkdown(deep)).not.toThrow()
  })

  it('flattens to plain text', () => {
    expect(plainText('**Welcome** to [the](https://x.y) _server_')).toBe('Welcome to the server')
  })
})
