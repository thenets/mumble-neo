// The screen-share picker page (static/share.html). window.neoShare comes
// from share-preload.ts; share.ts answers the page's getDisplayMedia() with
// what is chosen here.

import type { ShareOffer, ShareSource } from './ipc'

interface NeoShare {
  sources(): Promise<ShareOffer | null>
  choose(choice: { id: string; audio: boolean } | null): void
}

const api = (window as unknown as { neoShare?: NeoShare }).neoShare
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const grid = $<HTMLDivElement>('grid')
const shareBtn = $<HTMLButtonElement>('share')
const audio = $<HTMLInputElement>('audio')

let offer: ShareOffer | null = null
let kind: ShareSource['kind'] = 'screen'
let selected: string | null = null

function render(): void {
  const list = (offer?.sources ?? []).filter((s) => s.kind === kind)
  $('tab-screen').setAttribute('aria-selected', String(kind === 'screen'))
  $('tab-window').setAttribute('aria-selected', String(kind === 'window'))
  grid.replaceChildren(
    ...list.map((s) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'source'
      b.dataset.id = s.id
      b.setAttribute('aria-pressed', String(s.id === selected))
      if (s.thumbnail) {
        const img = document.createElement('img')
        img.className = 'thumb'
        img.src = s.thumbnail
        img.alt = ''
        b.append(img)
      }
      const label = document.createElement('span')
      if (s.icon) {
        const icon = document.createElement('img')
        icon.className = 'icon'
        icon.src = s.icon
        icon.alt = ''
        label.append(icon)
      }
      label.append(s.name)
      b.append(label)
      b.addEventListener('click', () => {
        selected = s.id
        render()
      })
      b.addEventListener('dblclick', () => {
        selected = s.id
        done(true)
      })
      return b
    }),
  )
  if (list.length === 0) grid.textContent = kind === 'screen' ? 'No screens to share.' : 'No windows to share.'
  shareBtn.disabled = !selected
}

function done(ok: boolean): void {
  api?.choose(ok && selected ? { id: selected, audio: audio.checked } : null)
}

$('tab-screen').addEventListener('click', () => ((kind = 'screen'), render()))
$('tab-window').addEventListener('click', () => ((kind = 'window'), render()))
$('cancel').addEventListener('click', () => done(false))
shareBtn.addEventListener('click', () => done(true))
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') done(false)
  if (e.key === 'Enter' && selected) done(true)
})

void api?.sources().then((o) => {
  offer = o
  if (!o) return
  $('audio-row').hidden = !(o.audio && o.audioRequested)
  audio.checked = o.audio && o.audioRequested
  // One source (the Wayland portal stands behind it): preselect it.
  if (o.sources.length === 1) {
    selected = o.sources[0].id
    kind = o.sources[0].kind
  } else if (!o.sources.some((s) => s.kind === 'screen')) kind = 'window'
  render()
})
