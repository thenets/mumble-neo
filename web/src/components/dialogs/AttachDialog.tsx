// Send pasted, dropped or picked pictures to the chat. Each file is made to
// fit the server's live limits as soon as it is offered (chatImage.ts: any
// image the browser decodes, converted and resized or compressed when it
// has to be, never cropped), and the list shows what will really go: a
// thumbnail of it, its name, type, size in pixels and bytes, and what it was
// made from; a file that is not a picture, or one that cannot be made small
// enough, says why. Remove takes one out of a longer list, an optional
// message goes with them, Send (Enter in the message) closes the dialog and
// the upload's progress shows in the chat (ChatTransfers); Cancel (Escape)
// sends nothing. When an admin changes the limit while it is open, every
// picture is fitted again. Rendered by ChatPanel, which owns the send
// (onSend).

import { useEffect, useRef, useState } from 'react'
import { Modal } from '../Modal'
import { formatBytes, offerError, removeAt } from './attachModel'
import { prepareChatImage, type PreparedImage } from './chatImage'
import { CHAT_MAX_SIDE, chatTypeLabel } from './chatImageFit'
import { Field, Notice, useBusy } from './ui'

export interface AttachDialogProps {
  files: readonly File[]
  /** Where the composer sends ("#Lobby", "@Alice"). */
  to: string
  /** The server's attachment limit (0: attachments off). */
  maxBytes: number
  /** The longest side a picture is sent at (default CHAT_MAX_SIDE). */
  maxSide?: number
  /** The message length limit. */
  maxLength: number
  /** The composer's draft, offered as the message. */
  caption: string
  /** Send the prepared pictures; resolves true once it has started (the dialog closes). */
  onSend: (images: readonly PreparedImage[], caption: string) => Promise<boolean>
  onClose: () => void
}

type Prep = { state: 'preparing' } | { state: 'ready'; img: PreparedImage } | { state: 'error'; message: string }

export function AttachDialog({ files: offered, to, maxBytes, maxSide = CHAT_MAX_SIDE, maxLength, caption: draft, onSend, onClose }: AttachDialogProps) {
  const [files, setFiles] = useState(offered)
  const [caption, setCaption] = useState(draft)
  const [busy, run] = useBusy()
  const preps = usePrepared(files, maxBytes, maxSide)
  const urls = useObjectUrls(files, preps)
  const off = maxBytes <= 0
  const problem = offerError(files.length, maxBytes)
  const states = files.map((f) => preps.get(f) ?? { state: 'preparing' as const })
  const ready = states.filter((p): p is Extract<Prep, { state: 'ready' }> => p.state === 'ready')
  const bad = states.filter((p) => p.state === 'error').length
  const preparing = states.some((p) => p.state === 'preparing')
  const canSend = !problem && files.length > 0 && ready.length === files.length
  const noun = files.length === 1 ? 'this image' : `${files.length} images`
  const total = ready.reduce((n, p) => n + p.img.blob.size, 0)

  // Removing the last file leaves nothing to send.
  useEffect(() => {
    if (files.length === 0) onClose()
  }, [files.length, onClose])

  // Enter while the pictures are still being fitted is kept and carried out
  // once they are ready (the Send button itself waits); a picture that turns
  // out not to be sendable drops it.
  const [queued, setQueued] = useState(false)
  useEffect(() => {
    if (!queued) return
    if (bad > 0 || problem) setQueued(false)
    else if (canSend) {
      setQueued(false)
      send()
    }
  })

  const send = () => {
    if (preparing && !problem && bad === 0 && !busy) {
      setQueued(true)
      return
    }
    if (!canSend || busy) return
    void run(async () => {
      if (await onSend(
        ready.map((p) => p.img),
        caption.trim(),
      ))
        onClose()
    })
  }

  return (
    <Modal
      size="sm"
      className="attach-dialog"
      title={off ? 'Attachments are off' : `Send ${noun}?`}
      description={`To ${to} · ${preparing ? 'Fitting to the server’s limits…' : formatBytes(total)}`}
      onClose={onClose}
      footer={
        off ? (
          <button type="button" className="v-btn dlg-btn is-primary" data-autofocus="" onClick={onClose}>
            Close
          </button>
        ) : (
          <>
            <button type="button" className="v-btn dlg-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" form="attach-form" className="v-btn dlg-btn is-primary" disabled={!canSend || busy} aria-busy={busy || preparing || undefined}>
              Send
            </button>
          </>
        )
      }
    >
      {problem && <Notice tone="warn">{problem}</Notice>}
      {/* One file says why under its name; a list says what to do about it. */}
      {!problem && bad > 0 && files.length > 1 && (
        <Notice tone="warn">{bad === files.length ? 'None of these files can be sent here.' : `Remove what cannot be sent (${bad} of ${files.length}) to send the rest.`}</Notice>
      )}
      <ul className={`attach-list${files.length === 1 && urls.has(files[0]!) ? ' is-single' : ''}`} aria-label="Files to send">
        {files.map((f, i) => {
          const p = states[i]!
          const url = urls.get(f)
          return (
            <li key={fileKey(f)} className="attach-item" data-attach-item={f.name} data-attach-state={p.state}>
              <span className="attach-thumb">{url ? <Thumb url={url} /> : <FileIcon />}</span>
              <span className="attach-meta">
                <span className="attach-name" title={f.name}>
                  {p.state === 'ready' ? p.img.name : f.name || 'Pasted image'}
                </span>
                {p.state === 'ready' ? (
                  <>
                    <span className="dlg-hint attach-out" data-attach-out="">
                      {chatTypeLabel(p.img.type)} · {p.img.width} × {p.img.height} · {formatBytes(p.img.blob.size)}
                    </span>
                    <span className="dlg-hint attach-from">
                      {p.img.converted
                        ? `Made to fit from ${p.img.source.format} · ${p.img.source.width} × ${p.img.source.height} · ${formatBytes(p.img.source.size)}`
                        : 'Sent as it is'}
                      {p.img.firstFrameOnly ? ' (first frame only)' : ''}
                    </span>
                  </>
                ) : p.state === 'preparing' ? (
                  <span className="dlg-hint">{formatBytes(f.size)} · Fitting to the server’s limits…</span>
                ) : (
                  <>
                    <span className="dlg-hint">{formatBytes(f.size)}</span>
                    {!off && <span className="dlg-error">{p.message}</span>}
                  </>
                )}
              </span>
              {files.length > 1 && (
                <button type="button" className="v-btn dlg-btn is-small" aria-label={`Remove ${f.name || 'this file'}`} disabled={busy} onClick={() => setFiles((l) => removeAt(l, i))}>
                  Remove
                </button>
              )}
            </li>
          )
        })}
      </ul>
      {!off && (
        <form
          id="attach-form"
          className="dlg-form attach-form"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <Field label="Message (optional):">
            {(p) => (
              <input
                {...p}
                className="v-field dlg-input"
                value={caption}
                maxLength={maxLength}
                autoComplete="off"
                data-autofocus=""
                disabled={busy}
                onChange={(e) => setCaption(e.target.value)}
                // The browser skips implicit submission while Send is
                // disabled (still fitting), so Enter is handled here.
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  send()
                }}
              />
            )}
          </Field>
        </form>
      )}
    </Modal>
  )
}

/**
 * Each file fitted to the limits, one at a time (a 4096 px canvas is 64 MB).
 * A file keeps its result while the limits stay (Remove fits nothing again);
 * new limits fit every file again. Results of an older round are dropped.
 */
function usePrepared(files: readonly File[], maxBytes: number, maxSide: number): ReadonlyMap<File, Prep> {
  const limits = `${maxBytes}/${maxSide}`
  const [preps, setPreps] = useState<{ limits: string; map: ReadonlyMap<File, Prep> }>({ limits, map: new Map() })
  const current = preps.limits === limits ? preps.map : new Map<File, Prep>()
  const doneRef = useRef(current)
  doneRef.current = current
  useEffect(() => {
    let live = true
    if (maxBytes <= 0) return
    void (async () => {
      for (const f of files) {
        if (!live) return
        if (doneRef.current.has(f)) continue
        let p: Prep
        try {
          p = { state: 'ready', img: await prepareChatImage(f, { maxBytes, maxSide }) }
        } catch (e) {
          p = { state: 'error', message: e instanceof Error ? e.message : String(e) }
        }
        if (!live) return
        setPreps((s) => ({ limits, map: new Map(s.limits === limits ? s.map : []).set(f, p) }))
      }
    })()
    return () => {
      live = false
    }
  }, [files, maxBytes, maxSide, limits])
  return current
}

/** A thumbnail that falls back to the file icon for pictures the browser cannot draw. */
function Thumb({ url }: { url: string }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [url])
  return broken ? <FileIcon /> : <img src={url} alt="" draggable={false} onError={() => setBroken(true)} />
}

function FileIcon() {
  return (
    <svg className="attach-fileicon" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M7.5 2.5h12l6 6v21h-18z" fill="#fff" stroke="#8a9bb0" />
      <path d="M19.5 2.5v6h6" fill="#e3ebf5" stroke="#8a9bb0" strokeLinejoin="round" />
      <path d="M11 14h10M11 18h10M11 22h7" stroke="#b5c3d3" strokeLinecap="round" />
    </svg>
  )
}

/** A stable list key per File (names repeat: every pasted screenshot is image.png). */
const ids = new WeakMap<File, number>()
let nextId = 0
function fileKey(f: File): number {
  let id = ids.get(f)
  if (id === undefined) ids.set(f, (id = ++nextId))
  return id
}

/**
 * Object URLs for the thumbnails: the picture that will be sent once it is
 * ready, the picked file before (an image type only); revoked when replaced,
 * when the file leaves the list, and on unmount.
 */
function useObjectUrls(files: readonly File[], preps: ReadonlyMap<File, Prep>): ReadonlyMap<File, string> {
  const made = useRef(new Map<File, { src: Blob; url: string }>())
  const [, bump] = useState(0)
  useEffect(() => {
    const m = made.current
    let changed = false
    for (const f of files) {
      const p = preps.get(f)
      const src = p?.state === 'ready' ? p.img.blob : p?.state === 'error' || !f.type.startsWith('image/') ? null : f
      const cur = m.get(f)
      if (cur?.src === src) continue
      if (cur) URL.revokeObjectURL(cur.url)
      if (src) m.set(f, { src, url: URL.createObjectURL(src) })
      else m.delete(f)
      changed = true
    }
    for (const [f, e] of m) {
      if (!files.includes(f)) {
        URL.revokeObjectURL(e.url)
        m.delete(f)
        changed = true
      }
    }
    if (changed) bump((n) => n + 1)
  }, [files, preps])
  useEffect(() => {
    const m = made.current
    return () => {
      for (const e of m.values()) URL.revokeObjectURL(e.url)
      m.clear()
    }
  }, [])
  return new Map([...made.current].map(([f, e]) => [f, e.url]))
}
