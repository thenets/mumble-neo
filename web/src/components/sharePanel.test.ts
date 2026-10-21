// SharePanel's markup (rendered to a string: the suite runs in Node) and the
// share mode actions behind it. The panel in a real browser is covered by
// screenshare-ui-test.mjs.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ShareMode } from '../contracts/engine'
import type { AppEngine } from '../engineFactory'
import { setSetting, settingsStore } from '../settings/store'
import { SHARE_MODE_INFO, localShareStore, setSharingMode, startSharing } from '../state/share'
import { SharePanel, type SharePanelProps } from './UserTile'

const render = (p: Partial<SharePanelProps> = {}) =>
  renderToStaticMarkup(createElement(SharePanel, { mode: 'fast', onMode: () => undefined, onClose: () => undefined, onStart: () => undefined, ...p }))

/** The radios in markup order: [value, checked]. */
const radios = (html: string): [string, boolean][] =>
  [...html.matchAll(/<input [^>]*name="share-mode"[^>]*>/g)].map((m) => [/value="(\w+)"/.exec(m[0])![1]!, / checked=""/.test(m[0])])

describe('SharePanel', () => {
  it('before a share: the mode as a two-option segmented control, its hint, Share audio and Choose screen', () => {
    const html = render({ mode: 'fast', shareAudio: true })
    expect(html).toContain('<fieldset class="share-mode">')
    expect(html).toContain('<legend class="sr-only">Share mode</legend>')
    expect(radios(html)).toEqual([
      ['quality', false],
      ['fast', true],
    ])
    expect(html).toContain('>High quality<')
    expect(html).toContain('>Fast<')
    // The chosen option's hint shows; each option carries its own in a tooltip.
    expect(html).toContain(SHARE_MODE_INFO.fast.hint)
    expect(html).toContain(`title="${SHARE_MODE_INFO.quality.hint}"`)
    expect(html).toMatch(/<input type="checkbox" checked=""/)
    expect(html).toContain('Choose screen…')
    expect(html).toContain('data-share-panel="start"')
  })

  it('reflects high quality when chosen', () => {
    const html = render({ mode: 'quality' })
    expect(radios(html)).toEqual([
      ['quality', true],
      ['fast', false],
    ])
    expect(html).toContain(SHARE_MODE_INFO.quality.hint)
    expect(html).toMatch(/up to 5 fps/)
  })

  it('while live: the mode only, says viewers keep watching, and closes with Done', () => {
    const html = render({ live: true, mode: 'quality' })
    expect(html).toContain('data-share-panel="live"')
    expect(radios(html)).toEqual([
      ['quality', true],
      ['fast', false],
    ])
    expect(html).toContain('viewers keep watching')
    expect(html).not.toContain('type="checkbox"')
    expect(html).not.toContain('Choose screen')
    expect(html).toContain('>Done<')
  })

  it('names both modes with the rate the user can expect', () => {
    expect(SHARE_MODE_INFO.quality.label).toBe('High quality')
    expect(SHARE_MODE_INFO.fast.label).toBe('Fast')
    expect(SHARE_MODE_INFO.quality.hint).toMatch(/5 fps/)
    expect(SHARE_MODE_INFO.fast.hint).toMatch(/30 fps/)
  })
})

describe('share mode actions', () => {
  const engine = (calls: unknown[]) =>
    ({
      startShare: vi.fn(async (o: unknown) => {
        calls.push(['start', o])
        return { ok: true as const }
      }),
      setShareMode: vi.fn(async (m: ShareMode) => {
        calls.push(['mode', m])
        return { ok: true as const }
      }),
    }) as unknown as AppEngine

  afterEach(() => {
    localShareStore.set({ phase: 'idle' })
    setSetting('shareMode', 'fast')
  })

  it('a share starts in the remembered mode', async () => {
    const calls: unknown[] = []
    setSetting('shareMode', 'quality')
    setSetting('shareAudio', true)
    await startSharing(engine(calls))
    expect(calls).toEqual([['start', { audio: true, mode: 'quality' }]])
  })

  it('choosing before a share only remembers it; while live it switches the share', async () => {
    const calls: unknown[] = []
    const e = engine(calls)
    await setSharingMode(e, 'quality')
    expect(settingsStore.get().shareMode).toBe('quality')
    expect(calls).toEqual([])
    localShareStore.set({ phase: 'live', shareId: 1, width: 1280, height: 720, framerate: 5, mode: 'quality', hasAudio: false, audioCaptured: false })
    await setSharingMode(e, 'quality')
    expect(calls).toEqual([])
    await setSharingMode(e, 'fast')
    expect(settingsStore.get().shareMode).toBe('fast')
    expect(calls).toEqual([['mode', 'fast']])
  })
})
