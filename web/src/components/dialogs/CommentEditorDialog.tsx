// Your comment (Markdown subset, previewed and sanitised; long text goes up as
// a comment blob), or someone else's: shown read only, with Reset comment /
// Reset avatar for holders of ResetUserContent.

import { useEffect, useState } from 'react'
import { Perm, type SessionId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toast, toastError, toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { Markdown } from './markdown'
import { MarkdownEditor } from './MarkdownEditor'
import { errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Notice, useBusy, utf8Length } from './ui'

const DEFAULT_INLINE = 128

/** The user's comment text, fetching the blob when only its hash is known. */
function useCommentText(comment: string | undefined, hash: Uint8Array | undefined): { text: string; loaded: boolean } {
  const engine = useEngine()
  const [fetched, setFetched] = useState<{ key: string; text: string } | null>(null)
  const key = hash ? [...hash].join('.') : ''
  useEffect(() => {
    if (comment !== undefined || !hash || fetched?.key === key) return
    let live = true
    engine
      .fetchBlob(hash)
      .then((b) => b.text())
      .then((text) => live && setFetched({ key, text }))
      .catch((e) => {
        if (live) setFetched({ key, text: '' })
        toastError(e, 'Loading the comment')
      })
    return () => {
      live = false
    }
  }, [engine, comment, hash, key, fetched?.key])
  if (comment !== undefined) return { text: comment, loaded: true }
  if (!hash) return { text: '', loaded: true }
  return fetched?.key === key ? { text: fetched.text, loaded: true } : { text: '', loaded: false }
}

export function CommentEditorDialog({ session, onClose }: { session?: SessionId; onClose: () => void }) {
  const s = useServerState()
  const target = session ?? s.session ?? undefined
  const self = target === s.session
  if (self || target === undefined) return <OwnComment onClose={onClose} />
  return <OtherComment session={target} onClose={onClose} />
}

function OwnComment({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const me = s.session !== null ? s.users.get(s.session) : undefined
  const current = useCommentText(me?.comment, me?.commentHash)
  const [text, setText] = useState<string | null>(null)
  const [busy, run] = useBusy()
  const value = text ?? current.text
  const max = s.config?.maxCommentLength || 0
  const inline = s.config?.inlineTextThreshold || DEFAULT_INLINE
  const over = max > 0 && utf8Length(value) > max
  const dirty = text !== null && text !== current.text

  const save = (next: string) =>
    run(async () => {
      const v = next.trim() ? next : ''
      if (utf8Length(v) > inline) {
        try {
          await engine.putBlob('comment', new TextEncoder().encode(v), 'text/markdown')
        } catch (e) {
          toastError(e, 'Saving your comment')
          return
        }
        toast('Comment saved.', { kind: 'success' })
        onClose()
        return
      }
      const r = await engine.send({ type: 'userState', comment: v })
      if (toastResult(r, 'Saving your comment', { ctx: errorContext(s), success: v ? 'Comment saved.' : 'Comment cleared.' })) onClose()
    })

  return (
    <Modal
      title="Your comment"
      description="Everyone on the server can read it."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn is-danger-quiet dlg-footer-start" disabled={busy || (!current.text && !value)} onClick={() => void save('')}>
            Clear
          </button>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || !dirty || over || !me} onClick={() => void save(value)}>
            Save
          </button>
        </>
      }
    >
      {!me && <Notice tone="warn">Not connected.</Notice>}
      <MarkdownEditor
        label="Comment"
        value={value}
        onChange={setText}
        maxBytes={max || undefined}
        rows={8}
        disabled={!current.loaded}
        placeholder={current.loaded ? 'A few words about you…' : 'Loading…'}
        autoFocus
      />
    </Modal>
  )
}

function OtherComment({ session, onClose }: { session: SessionId; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const u = s.users.get(session)
  const can = useCan(undefined, Perm.ResetUserContent)
  const current = useCommentText(u?.comment, u?.commentHash)
  const [busy, run] = useBusy()
  const [name] = useState(() => u?.name ?? `session ${session}`)
  const ctx = errorContext(s)

  const reset = (what: 'comment' | 'avatar') =>
    run(async () => {
      const r = await engine.send(what === 'comment' ? { type: 'userState', session, comment: '' } : { type: 'userState', session, resetAvatar: true })
      toastResult(r, `Resetting the ${what}`, { ctx, success: `Reset ${name}’s ${what}.` })
    })

  return (
    <Modal
      title={`${name}’s comment`}
      onClose={onClose}
      footer={
        <>
          {can && (
            <>
              <button type="button" className="v-btn dlg-btn is-danger-quiet" disabled={busy || !u || (!u.comment && !u.commentHash)} onClick={() => void reset('comment')}>
                Reset comment
              </button>
              <button type="button" className="v-btn dlg-btn is-danger-quiet" disabled={busy || !u || !u.avatarHash} onClick={() => void reset('avatar')}>
                Reset avatar
              </button>
            </>
          )}
          <button type="button" className="v-btn dlg-btn" onClick={onClose} data-autofocus="">
            Close
          </button>
        </>
      }
    >
      {!u && <Notice tone="warn">{name} has left the server.</Notice>}
      <div className="md-preview">
        {!current.loaded ? <p className="dlg-hint">Loading…</p> : current.text.trim() ? <Markdown text={current.text} /> : <p className="dlg-hint">No comment.</p>}
      </div>
      {can === false && <p className="dlg-hint">Only users with Reset user content can clear someone else’s comment or avatar.</p>}
    </Modal>
  )
}
