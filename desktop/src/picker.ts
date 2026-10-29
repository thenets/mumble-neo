// The server picker page (static/picker.html): type an address or pick a
// recent server. window.neoPicker comes from preload.ts.

import type { PickerState } from './ipc'

interface NeoPicker {
  state(): Promise<PickerState | null>
  open(address: string): Promise<{ ok: boolean; error?: string; address?: string }>
  forget(address: string): Promise<boolean>
}

const api = (window as unknown as { neoPicker?: NeoPicker }).neoPicker
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const form = $<HTMLFormElement>('connect')
const input = $<HTMLInputElement>('address')
const button = $<HTMLButtonElement>('open')
const error = $<HTMLParagraphElement>('error')
const notice = $<HTMLParagraphElement>('notice')

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)} min ago`
  if (s < 129600) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} days ago`
}

async function open(address: string): Promise<void> {
  if (!api) return
  error.hidden = true
  button.disabled = true
  const r = await api.open(address)
  if (!r.ok) {
    button.disabled = false
    error.textContent = r.error ?? 'Cannot open that server.'
    error.hidden = false
  }
}

async function render(): Promise<void> {
  const s = api ? await api.state() : null
  if (!s) {
    notice.textContent = 'This page only works inside the Mumble Neo app.'
    notice.hidden = false
    return
  }
  $('version').textContent = `Mumble Neo desktop ${s.version}`
  notice.hidden = !s.notice
  if (s.notice) {
    notice.textContent = s.notice.text
    notice.classList.toggle('info', s.notice.kind === 'info')
  }
  if (!input.value && s.servers[0]) input.value = s.servers[0].address
  const list = $<HTMLUListElement>('servers')
  list.replaceChildren(
    ...s.servers.map((srv) => {
      const li = document.createElement('li')
      const go = document.createElement('button')
      go.type = 'button'
      go.className = 'open'
      go.textContent = srv.address
      go.title = `Open ${srv.address}`
      go.addEventListener('click', () => void open(srv.address))
      const when = document.createElement('small')
      when.textContent = `${srv.pinned ? 'certificate pinned · ' : ''}${ago(srv.lastUsed)}`
      const forget = document.createElement('button')
      forget.type = 'button'
      forget.className = 'quiet forget'
      forget.textContent = 'Forget'
      forget.title = `Forget ${srv.address} and its trusted certificate (the identity the server knows you by stays)`
      forget.addEventListener('click', async () => {
        await api?.forget(srv.address)
        if (input.value === srv.address) input.value = ''
        void render()
      })
      li.append(go, when, forget)
      return li
    }),
  )
  $('recent').hidden = s.servers.length === 0
}

form.addEventListener('submit', (e) => {
  e.preventDefault()
  void open(input.value)
})

void render()
