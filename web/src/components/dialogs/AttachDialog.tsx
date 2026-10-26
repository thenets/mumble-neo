// Send pasted, dropped or picked files to the chat: each file with a
// thumbnail (images, from an object URL revoked when it leaves the list or
// the dialog closes) or a file icon, its name and size, and why it cannot go
// (the attach button's wording); Remove takes one out of a longer list, an
// optional message goes with them, Send (Enter in the message) uploads them
// and sends one message, Cancel (Escape) sends nothing. Rendered by
// ChatPanel, which owns the upload and the send (onSend).

import { useEffect, useRef, useState } from 'react'
import { Modal } from '../Modal'
import { attachmentError, canSendFiles, formatBytes, offerError, previewable, removeAt } from './attachModel'
import { Field, Notice, useBusy } from './ui'

export interface AttachDialogProps {
  files: readonly File[]
  /** Where the composer sends ("#Lobby", "@Alice"). */
  to: string
  /** The server's attachment limit (0: attachments off). */
  maxBytes: number
  /** The message length limit. */
  maxLength: number
  /** The composer's draft, offered as the message. */
  caption: string
  /** Upload and send; resolves true once the message is out (the dialog closes). */
  onSend: (files: readonly File[], caption: string) => Promise<boolean>
  onClose: () => void
}

export function AttachDialog({ files: offered, to, maxBytes, maxLength, caption: draft, onSend, onClose }: AttachDialogProps) {
  const [files, setFiles] = useState(offered)
  const [caption, setCaption] = useState(draft)
  const [busy, run] = useBusy()
  const urls = useObjectUrls(files)
  const off = maxBytes <= 0
  const problem = offerError(files.length, maxBytes)
  const ready = canSendFiles(files, maxBytes)
  const bad = files.filter((f) => attachmentError(f, maxBytes) !== null).length
  const images = files.every((f) => previewable(f))
  const noun = files.length === 1 ? (images ? 'this image' : 'this file') : `${files.length} ${images ? 'images' : 'files'}`

  // Removing the last file leaves nothing to send.
  useEffect(() => {
    if (files.length === 0) onClose()
  }, [files.length, onClose])

  const send = () => {
    if (!ready || busy) return
    void run(async () => {
      if (await onSend(files, caption.trim())) onClose()
    })
  }

  return (
    <Modal
      size="sm"
      className="attach-dialog"
      title={off ? 'Attachments are off' : `Send ${noun}?`}
      description={`To ${to} · ${formatBytes(files.reduce((n, f) => n + f.size, 0))}`}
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
            <button type="submit" form="attach-form" className="v-btn dlg-btn is-primary" disabled={!ready || busy} aria-busy={busy || undefined}>
              {busy ? 'Sending…' : 'Send'}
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
          const err = attachmentError(f, maxBytes)
          const url = urls.get(f)
          return (
            <li key={fileKey(f)} className="attach-item" data-attach-item={f.name}>
              <span className="attach-thumb">{url ? <Thumb url={url} /> : <FileIcon />}</span>
              <span className="attach-meta">
                <span className="attach-name" title={f.name}>
                  {f.name || 'Pasted image'}
                </span>
                <span className="dlg-hint">
                  {typeLabel(f)} · {formatBytes(f.size)}
                </span>
                {err && !off && <span className="dlg-error">{err}</span>}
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
              />
            )}
          </Field>
        </form>
      )}
    </Modal>
  )
}

/** A thumbnail that falls back to the file icon for images the browser cannot draw (HEIC…). */
function Thumb({ url }: { url: string }) {
  const [broken, setBroken] = useState(false)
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

/** "PNG image", "PDF file", "File". */
function typeLabel(f: File): string {
  const sub = f.type.split('/')[1]?.split(/[+;.-]/)[0]?.toUpperCase()
  const ext = /\.([a-z0-9]{1,5})$/i.exec(f.name)?.[1]?.toUpperCase()
  const name = sub === 'JPEG' ? 'JPEG' : (sub ?? ext)
  if (!name) return 'File'
  return previewable(f) ? `${name} image` : `${name} file`
}

/** A stable list key per File (names repeat: every pasted screenshot is image.png). */
const ids = new WeakMap<File, number>()
let nextId = 0
function fileKey(f: File): number {
  let id = ids.get(f)
  if (id === undefined) ids.set(f, (id = ++nextId))
  return id
}

/** Object URLs for the images in the list: made once per file, revoked when it leaves or on unmount. */
function useObjectUrls(files: readonly File[]): ReadonlyMap<File, string> {
  const made = useRef(new Map<File, string>())
  const [, bump] = useState(0)
  useEffect(() => {
    const m = made.current
    let changed = false
    for (const f of files) {
      if (!m.has(f) && previewable(f)) {
        m.set(f, URL.createObjectURL(f))
        changed = true
      }
    }
    for (const [f, url] of m) {
      if (!files.includes(f)) {
        URL.revokeObjectURL(url)
        m.delete(f)
        changed = true
      }
    }
    if (changed) bump((n) => n + 1)
  }, [files])
  useEffect(() => {
    const m = made.current
    return () => {
      for (const url of m.values()) URL.revokeObjectURL(url)
      m.clear()
    }
  }, [])
  return made.current
}
