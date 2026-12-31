import { describe, expect, it } from 'vitest'
import indexHtml from '../../index.html?raw'
import { LOGO_ACCENT, LOGO_GLOW, LOGO_MARK } from './logo'

// Not a literal import: the typecheck also runs where design/ is absent (the server image).
const art = await import(/* @vite-ignore */ new URL('../../../design/icons/art.mjs', import.meta.url).href)

describe('the web logo', () => {
  it('is the mark and the tile of design/icons/art.mjs', () => {
    expect(LOGO_MARK).toEqual(art.MARK)
    expect(LOGO_ACCENT).toBe(art.ACCENT)
    expect(LOGO_GLOW).toBe(art.GLOW)
  })

  it('is the favicon too', () => {
    const href = /<link rel="icon" href="data:image\/svg\+xml,([^"]+)"/.exec(indexHtml)?.[1] ?? ''
    const svg = decodeURIComponent(href)
    const c = LOGO_MARK.capsule
    expect(svg).toContain(`d='${LOGO_MARK.cradle}'`)
    expect(svg).toContain(`<rect x='${c.x}' y='${c.y}' width='${c.width}' height='${c.height}' rx='${c.rx}'`)
    expect(svg).toContain(`fill='${LOGO_ACCENT}'`)
    expect(svg).toContain(`stop-color='${LOGO_GLOW}'`)
  })
})
