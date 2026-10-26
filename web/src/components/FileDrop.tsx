// Files dragged over the conversation window (or the phone layout): a drop
// target over the whole client area naming where the composer sends, and the
// drop, which offers the files to the composer's confirmation dialog
// (state/ui offerAttachments). Dragged text and links are left alone.
//
// dragenter / dragleave fire for every child the pointer crosses, so the
// overlay counts them (and trusts a relatedTarget outside the window when
// the browser gives one); drop, dragend, Escape and a drag seen outside the
// window all clear it. Files dropped anywhere else on the page are swallowed
// rather than opened in place of the call.

import { useEffect, useRef, useState, type RefObject } from 'react'
import { Perm } from '../contracts/domain'
import { can, selfUser, useApp } from '../state/app'
import { offerAttachments, useUi } from '../state/ui'
import { Glyph } from './convIcons'
import { carriesFiles, formatBytes, transferFiles } from './dialogs/attachModel'

/** Where the composer sends, as it names it: "#Lobby", "#Lobby and its subchannels", "@Alice". */
export function useComposerTarget(): { to: string; canSend: boolean } {
  const self = useApp(selfUser)
  const channelName = useApp((s) => (self ? (s.channels.get(self.channel)?.name ?? '') : ''))
  const target = useUi((s) => s.chatTarget)
  const dmName = useApp((s) => (target.kind === 'user' ? (s.users.get(target.session)?.name ?? '') : ''))
  const connected = useApp((s) => s.status.phase === 'connected')
  const canText = useApp((s) => (self ? can(s, self.channel, Perm.TextMessage) : false))
  const to = target.kind === 'user' ? `@${dmName}` : target.kind === 'tree' ? `#${channelName} and its subchannels` : `#${channelName}`
  return { to, canSend: connected && canText }
}

type Over = 'none' | 'files'

/** The drop target over rootRef's window; render it inside that window's client area. */
export function FileDropOverlay({ rootRef, enabled }: { rootRef: RefObject<HTMLElement | null>; enabled: boolean }) {
  const { to, canSend } = useComposerTarget()
  const maxBytes = useApp((s) => s.config?.maxAttachmentBytes ?? 0)
  const offerOpen = useUi((s) => s.attachOffer !== null)
  const accepts = canSend && maxBytes > 0
  const acceptsRef = useRef(accepts)
  acceptsRef.current = accepts
  const [over, setOver] = useState<Over>('none')
  const on = enabled && !offerOpen

  useEffect(() => {
    const root = rootRef.current
    if (!root || !on) return
    let depth = 0
    const clear = () => {
      depth = 0
      setOver('none')
    }
    const effect = () => (acceptsRef.current ? 'copy' : 'none')

    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      e.preventDefault()
      depth++
      setOver('files')
    }
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = effect()
      // A drag that started before the listeners (or whose enter was lost) still shows.
      if (depth === 0) depth = 1
      setOver('files')
    }
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      const next = e.relatedTarget as Node | null
      // Safari gives no relatedTarget: then only the count says the pointer left.
      if (next && !root.contains(next)) return clear()
      depth = Math.max(0, depth - 1)
      if (depth === 0) setOver('none')
    }
    const onDrop = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      clear()
      if (acceptsRef.current) offerAttachments(transferFiles(e.dataTransfer))
    }
    // Outside the window: the overlay goes, and a dropped file does not
    // replace the page (the call) with itself.
    const onDocOver = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      e.preventDefault()
      if (!root.contains(e.target as Node | null)) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
        if (depth) clear()
      }
    }
    const onDocDrop = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return
      e.preventDefault()
      clear()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && depth) clear()
    }

    root.addEventListener('dragenter', onEnter)
    root.addEventListener('dragover', onOver)
    root.addEventListener('dragleave', onLeave)
    root.addEventListener('drop', onDrop)
    document.addEventListener('dragover', onDocOver)
    document.addEventListener('drop', onDocDrop)
    document.addEventListener('dragend', clear)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', clear)
    return () => {
      root.removeEventListener('dragenter', onEnter)
      root.removeEventListener('dragover', onOver)
      root.removeEventListener('dragleave', onLeave)
      root.removeEventListener('drop', onDrop)
      document.removeEventListener('dragover', onDocOver)
      document.removeEventListener('drop', onDocDrop)
      document.removeEventListener('dragend', clear)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', clear)
      setOver('none')
    }
  }, [rootRef, on])

  if (over === 'none' || !on) return null
  const title = !canSend ? `You cannot send messages to ${to}` : maxBytes <= 0 ? 'This server does not take attachments' : `Drop to send to ${to}`
  return (
    <div className={`conv-drop${accepts ? '' : ' is-refused'}`} data-file-drop aria-hidden="true">
      <div className="conv-drop__box">
        <Glyph name="attach" size={32} className="conv-drop__icon" />
        <div className="conv-drop__title">{title}</div>
        {accepts ? <div className="conv-drop__sub">PNG, JPEG, WebP or GIF, up to {formatBytes(maxBytes)} each</div> : null}
      </div>
    </div>
  )
}
