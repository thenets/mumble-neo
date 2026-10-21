import { describe, expect, it } from 'vitest'
import { computeUiBuildId, hashedFile, injectUiBuildMeta, uiBuildPlugin, UI_BUILD_FILE, UI_BUILD_LENGTH } from './uiBuild'

const HTML = '<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8" />\n    <title>x</title>\n  </head>\n</html>\n'

describe('computeUiBuildId', () => {
  const a = { fileName: 'assets/index-A.js', content: 'console.log(1)' }
  const b = { fileName: 'assets/index-B.css', content: new TextEncoder().encode('body{}') }

  it('is short hex and does not depend on the order', async () => {
    const id = await computeUiBuildId([a, b])
    expect(id).toMatch(new RegExp(`^[0-9a-f]{${UI_BUILD_LENGTH}}$`))
    expect(await computeUiBuildId([b, a])).toBe(id)
  })

  it('changes with any content or file name', async () => {
    const id = await computeUiBuildId([a, b])
    expect(await computeUiBuildId([{ ...a, content: 'console.log(2)' }, b])).not.toBe(id)
    expect(await computeUiBuildId([{ ...a, fileName: 'assets/index-C.js' }, b])).not.toBe(id)
    expect(await computeUiBuildId([a])).not.toBe(id)
  })

  it('leaves out source maps, html and its own file', () => {
    expect(hashedFile('assets/index-A.js.map')).toBe(false)
    expect(hashedFile('index.html')).toBe(false)
    expect(hashedFile(UI_BUILD_FILE)).toBe(false)
    expect(hashedFile('assets/rnnoise-x.wasm')).toBe(true)
  })
})

describe('injectUiBuildMeta', () => {
  it('puts the meta right after <meta charset>', () => {
    const out = injectUiBuildMeta(HTML, 'abc123')
    expect(out).toContain('<meta charset="utf-8" />\n    <meta name="neo-ui-build" content="abc123" />')
  })

  it('replaces an earlier meta instead of adding a second', () => {
    const out = injectUiBuildMeta(injectUiBuildMeta(HTML, 'one'), 'two')
    expect(out.match(/neo-ui-build/g)).toHaveLength(1)
    expect(out).toContain('content="two"')
  })

  it('falls back to <head> and refuses html without one', () => {
    expect(injectUiBuildMeta('<html><head><title>x</title></head></html>', 'z')).toContain('<head>\n    <meta name="neo-ui-build" content="z" />')
    expect(() => injectUiBuildMeta('<p>no head</p>', 'z')).toThrow()
  })
})

describe('uiBuildPlugin', () => {
  type Emitted = { type: string; fileName: string; source: string }
  const run = async (bundle: Record<string, unknown>) => {
    const emitted: Emitted[] = []
    const plugin = uiBuildPlugin()
    const hook = plugin.generateBundle as unknown as (this: unknown, o: unknown, b: unknown) => Promise<void>
    await hook.call({ emitFile: (f: Emitted) => emitted.push(f) }, {}, bundle)
    return emitted
  }
  const bundle = (code: string) => ({
    'index.html': { type: 'asset', fileName: 'index.html', source: HTML },
    'assets/index-A.js': { type: 'chunk', fileName: 'assets/index-A.js', code },
    'assets/index-A.js.map': { type: 'asset', fileName: 'assets/index-A.js.map', source: '{"random":' + Math.random() + '}' },
    'assets/worker-B.js': { type: 'asset', fileName: 'assets/worker-B.js', source: new TextEncoder().encode('self.x=1') },
  })

  it('only runs in a build', () => {
    expect(uiBuildPlugin().apply).toBe('build')
  })

  it('writes the same id into index.html and ui-build.json', async () => {
    const b = bundle('console.log(1)')
    const emitted = await run(b)
    expect(emitted).toHaveLength(1)
    const file = emitted[0]!
    expect(file.fileName).toBe(UI_BUILD_FILE)
    const { id } = JSON.parse(file.source) as { id: string }
    expect(id).toMatch(/^[0-9a-f]{12}$/)
    expect(b['index.html'].source).toContain(`<meta name="neo-ui-build" content="${id}" />`)
  })

  it('is stable across identical builds (maps aside) and differs when the code does', async () => {
    const id = async (code: string) => (JSON.parse((await run(bundle(code)))[0]!.source) as { id: string }).id
    const one = await id('console.log(1)')
    expect(await id('console.log(1)')).toBe(one)
    expect(await id('console.log(2)')).not.toBe(one)
  })
})
