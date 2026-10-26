// Chat: the log (scrolled to the bottom unless the reader has scrolled up,
// because yanking the view down is the classic chat bug), grouped under day
// headings ("Today"), with a card for each screen share you can watch; and
// the composer, which sends to your channel, your channel's whole tree, or
// one user, and attaches pictures. Images pasted into the field, dropped on
// the window (FileDrop) or picked with the paperclip all wait in one
// confirmation dialog (AttachDialog), which fits each to the server's live
// limits; the upload (putBlob('attachment')) then shows its progress inline
// in the log until the message replaces it, and a picture on its way to you
// shows "Receiving …" until it arrives (ChatTransfers). Message text is the
// sanitised Markdown subset; attachments are blobs fetched through the
// engine, and a picture opens in the photo viewer (photo/PhotoViewer.tsx).

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react'
import { Perm, type ChatLine } from '../contracts/domain'
import type { TextCommand } from '../contracts/commands'
import { can, dispatch, selfUser, useApp } from '../state/app'
import { run, useEngine } from '../state/engine'
import { SHARE_MODE_INFO, startWatching, useShareSupport, watchBlocker } from '../state/share'
import { openPhoto } from '../state/photo'
import { shallowArray } from '../state/store'
import { offerAttachments, setUi, useUi, type ChatTarget } from '../state/ui'
import { useSetting } from '../settings/useSettings'
import { Avatar, hex, useBlob } from './Avatar'
import { beep } from './beep'
import { Glyph } from './convIcons'
import { AttachDialog } from './dialogs/AttachDialog'
import { transferFiles } from './dialogs/attachModel'
import { AVATAR_ACCEPT as IMAGE_ACCEPT } from './dialogs/avatarUpload'
import type { PreparedImage } from './dialogs/chatImage'
import { CancelledTransfer, ReceivingTransfer, SendingTransfers } from './ChatTransfers'
import { startSending, useCancelled, useOutgoing } from '../state/transfers'
import { Markdown } from './dialogs/markdown'
import { photoFileName, photoKey, sizeLabel } from './photo/photoModel'
import { useComposerTarget } from './FileDrop'
import { toast } from './Toast'

/** `touch`: the phone layout's composer (a growing textarea, 44px buttons; Enter sends). */
export function ChatPanel({ touch = false }: { touch?: boolean }) {
  const engine = useEngine()
  const lines = useApp((s) => s.chat)
  const connected = useApp((s) => s.status.phase === 'connected')
  const self = useApp(selfUser)
  const channelName = useApp((s) => (self ? (s.channels.get(self.channel)?.name ?? '') : ''))
  const target = useUi((s) => s.chatTarget)
  const dmUser = useApp((s) => (target.kind === 'user' ? (s.users.get(target.session) ?? null) : null))
  const canText = useApp((s) => (self ? can(s, self.channel, Perm.TextMessage) : false))
  const { to } = useComposerTarget()
  const offer = useUi((s) => s.attachOffer)
  const maxLength = useApp((s) => s.config?.textMessageLength || 5000)
  const maxAttachment = useApp((s) => s.config?.maxAttachmentBytes ?? 0)
  const groupMessages = useSetting('groupMessages')
  const sendKey = useSetting('sendKey')
  const highlight = useSetting('highlightMentions')
  const notify = useSetting('notifySound')
  const names = useApp((s) => (s.session === null ? null : (s.users.get(s.session)?.name ?? null)))

  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const fileRef = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState('')

  // A direct-message target that left falls back to the channel.
  useEffect(() => {
    if (target.kind === 'user' && !dmUser) setUi({ chatTarget: { kind: 'channel' } })
  }, [target, dmUser])

  const sending = useOutgoing().length
  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight
  }, [lines, sending])

  // A log that shrinks (the on-screen keyboard, a growing composer, the
  // viewer opening) keeps its newest line in view while it was at the bottom.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useNotifySound(lines, notify, self?.session ?? null)

  // Files left waiting when the chat goes away (a disconnect) are dropped with it.
  useEffect(() => () => setUi({ attachOffer: null }), [])

  const placeholder = `Message ${to}`

  /** Send one message; true once the server took it (and it is in the log). */
  const post = async (text: string, attachments?: Uint8Array[]): Promise<boolean> => {
    if ((!text && !attachments?.length) || !self) return false
    if (text.length > maxLength) {
      toast(`Messages are limited to ${maxLength} characters.`, { kind: 'error' })
      return false
    }
    const cmd: TextCommand = { type: 'text', message: text, ...(attachments?.length ? { attachments } : {}) }
    if (target.kind === 'user') cmd.sessions = [target.session]
    else if (target.kind === 'tree') cmd.trees = [self.channel]
    else cmd.channels = [self.channel]
    const r = await run(engine, cmd)
    if (!r.ok) return false
    dispatch({
        type: 'chat',
        line: {
          from: self.name,
          fromSession: self.session,
          text,
          scope: target.kind === 'user' ? 'direct' : target.kind,
          targetId: target.kind === 'user' ? target.session : self.channel,
          at: Date.now(),
          ...(attachments?.length ? { attachments } : {}),
      },
    })
    return true
  }

  /** The composer's Send: the field empties at once and gets its text back if the send fails. */
  const send = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    void post(text).then((ok) => {
      if (!ok) setDraft(text)
    })
  }

  // The confirmation dialog's Send: the dialog closes and the pictures go up
  // with their progress inline in the log (ChatTransfers), then one message
  // with the caption as its text replaces the progress item.
  const sendFiles = async (images: readonly PreparedImage[], caption: string): Promise<boolean> => {
    startSending(engine, images, to, (hashes) => post(caption, hashes))
    setDraft('')
    return true
  }
  const closeOffer = useCallback(() => setUi({ attachOffer: null }), [])

  // Images picked with the attach button wait in the confirmation dialog, like pasted ones.
  const attach = (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.currentTarget.files ?? [])]
    e.currentTarget.value = ''
    offerAttachments(files)
  }

  // A paste that carries files (a screenshot, files copied in a file manager)
  // offers them instead of pasting their names; text pastes as ever.
  const paste = (e: ClipboardEvent<HTMLElement>) => {
    const files = transferFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    offerAttachments(files)
  }

  const canSend = connected && canText
  const days = dayLabels(lines)

  return (
    <div className="conv-chat">
      <div
        className="conv-chat__log chat"
        ref={scrollRef}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {lines.length === 0 ? (
          <div className="conv-chat__empty">
            <h2 className="conv-chat__empty-title">Welcome to Mumble Neo</h2>
            <p>Pick a channel to join it, and say something. {touch ? 'Press and hold' : 'Right-click'} anyone for more.</p>
          </div>
        ) : (
          lines.map((line, i) => (
            <Fragment key={line.id}>
              {days[i] ? <h2 className="v-group-head conv-chat__day">{days[i]}</h2> : null}
              <Message
                line={line}
                grouped={groupMessages && !days[i] && isGrouped(lines, i)}
                mention={highlight && names !== null && line.fromSession !== self?.session && mentions(line.text, names)}
              />
            </Fragment>
          ))
        )}
        <SendingTransfers />
        <ShareCards />
      </div>

      {touch ? (
        <form
          className="phone-composer composer"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <TargetPicker target={target} dmName={dmUser?.name ?? null} channelName={channelName} />
          <div className="phone-composer__row">
            <button
              className="v-btn v-btn--touch v-btn--icon phone-composer__attach"
              type="button"
              aria-label="Attach an image"
              title={maxAttachment > 0 ? 'Attach an image' : 'This server does not take attachments'}
              disabled={!canSend || maxAttachment <= 0}
              onClick={() => fileRef.current?.click()}
            >
              <Glyph name="attach" size={20} />
            </button>
            <input ref={fileRef} type="file" accept={IMAGE_ACCEPT} multiple hidden tabIndex={-1} onChange={attach} />
            <label className="phone-composer__field">
              <span className="v-sr-only">Message</span>
              <GrowingTextarea
                className="phone-composer__input composer-input"
                placeholder={placeholder}
                disabled={!canSend}
                value={draft}
                maxLength={maxLength}
                onChange={setDraft}
                onPaste={paste}
                onSend={send}
              />
            </label>
            <button
              className="v-btn v-btn--touch v-btn--icon v-btn--blue phone-composer__send"
              type="submit"
              aria-label="Send"
              title="Send"
              disabled={!canSend || !draft.trim()}
              // Keeps the focus (and the on-screen keyboard) in the field.
              onMouseDown={(e) => e.preventDefault()}
            >
              <SendGlyph />
            </button>
          </div>
        </form>
      ) : (
      <div className="conv-composer composer">
        <TargetPicker target={target} dmName={dmUser?.name ?? null} channelName={channelName} />
        <div className="conv-composer__row">
          <button
            className="v-btn v-btn--icon conv-composer__attach"
            type="button"
            aria-label="Attach an image"
            title={maxAttachment > 0 ? 'Attach an image' : 'This server does not take attachments'}
            disabled={!canSend || maxAttachment <= 0}
            onClick={() => fileRef.current?.click()}
          >
            <Glyph name="attach" />
          </button>
          <input ref={fileRef} type="file" accept={IMAGE_ACCEPT} multiple hidden tabIndex={-1} onChange={attach} />
          <label className="v-field v-field--box conv-composer__field">
            <span className="v-sr-only">Message</span>
            <input
              className="composer-input"
              placeholder={placeholder}
              disabled={!canSend}
              aria-label="Message"
              value={draft}
              maxLength={maxLength}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onPaste={paste}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key !== 'Enter') return
                const mod = e.ctrlKey || e.metaKey
                if (sendKey === 'ctrl-enter' ? !mod : mod) return
                e.preventDefault()
                send()
              }}
            />
          </label>
          <button className="v-btn v-btn--default conv-composer__send" type="button" disabled={!canSend || !draft.trim()} onClick={() => send()}>
            Send
          </button>
        </div>
      </div>
      )}
      {offer ? (
        <AttachDialog files={offer} to={to} maxBytes={maxAttachment} maxLength={maxLength} caption={draft} onSend={sendFiles} onClose={closeOffer} />
      ) : null}
    </div>
  )
}

/** The phone composer's max height: five 20px lines, the padding and the border. */
const GROW_MAX_PX = 126
const fieldSizing = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content')

/**
 * The phone's message field: one line that grows to about five, then
 * scrolls (field-sizing: content, measured by hand where that is missing).
 * Enter (the touch keyboard's Send key) sends and Shift+Enter breaks the
 * line; Enter that ends an IME composition is the IME's.
 */
function GrowingTextarea({
  className,
  placeholder,
  disabled,
  value,
  maxLength,
  onChange,
  onPaste,
  onSend,
}: {
  className: string
  placeholder: string
  disabled: boolean
  value: string
  maxLength: number
  onChange: (v: string) => void
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  onSend: () => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || fieldSizing) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight + 2, GROW_MAX_PX)}px`
  }, [value])
  return (
    <textarea
      ref={ref}
      className={className}
      rows={1}
      placeholder={placeholder}
      disabled={disabled}
      aria-label="Message"
      value={value}
      maxLength={maxLength}
      enterKeyHint="send"
      autoCapitalize="sentences"
      autoComplete="off"
      spellCheck
      onChange={(e) => onChange(e.currentTarget.value)}
      onPaste={onPaste}
      onKeyDown={(e) => {
        // keyCode 229: a key the IME is still processing (Safari ends compositions this way).
        if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
        e.preventDefault()
        onSend()
      }}
    />
  )
}

function SendGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M2 8l12-5.5-4 11-2.5-4.5z" />
    </svg>
  )
}

/** The heading above each line that starts a new day ("Today", "Yesterday", a date), by index. */
export function dayLabels(lines: readonly Pick<ChatLine, 'at'>[], now = Date.now()): (string | null)[] {
  const dayOf = (t: number) => new Date(t).toDateString()
  const today = dayOf(now)
  const yesterday = dayOf(now - 86_400_000)
  let prev = ''
  return lines.map((l) => {
    const d = dayOf(l.at)
    if (d === prev) return null
    prev = d
    if (d === today) return 'Today'
    if (d === yesterday) return 'Yesterday'
    return new Date(l.at).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
  })
}

/** A card for each screen share in your channel you could watch and are not watching. */
function ShareCards() {
  const engine = useEngine()
  const support = useShareSupport()
  const viewing = useUi((s) => s.viewing)
  const sharers = useApp(
    (s) => {
      const me = selfUser(s)
      if (!me) return []
      return [...s.users.values()].filter((u) => u.session !== me.session && u.channel === me.channel && u.screenShare && !watchBlocker(s, u.session, support))
    },
    shallowArray,
  )
  const shown = sharers.filter((u) => u.session !== viewing)
  if (!shown.length) return null
  return (
    <>
      {shown.map((u) => {
        const fps = u.screenShare?.framerate ?? 0
        const mode = fps > 0 ? `${fps <= 5 ? SHARE_MODE_INFO.quality.label : SHARE_MODE_INFO.fast.label} · ${fps} fps` : 'Screen share'
        return (
          <div key={u.session} className="conv-sharecard" data-share-card={u.session}>
            <Glyph name="screen" size={32} className="conv-sharecard__icon" />
            <div className="conv-sharecard__text">
              <div className="conv-sharecard__title">{u.name} is sharing their screen</div>
              <div className="conv-sharecard__sub">
                {mode}
                {u.screenShare && u.screenShare.audioChannels > 0 ? ' · with audio' : ''}
              </div>
            </div>
            <button className="v-btn v-btn--default" type="button" aria-label={`Watch ${u.name}’s screen`} onClick={() => startWatching(engine, u.session)}>
              Watch
            </button>
          </div>
        )
      })}
    </>
  )
}

function TargetPicker({ target, dmName, channelName }: { target: ChatTarget; dmName: string | null; channelName: string }) {
  const opts: { t: ChatTarget; label: string; title: string }[] = [
    { t: { kind: 'channel' }, label: `#${channelName}`, title: 'Send to your channel' },
    { t: { kind: 'tree' }, label: 'Tree', title: 'Send to your channel and every channel below it' },
  ]
  if (target.kind === 'user' && dmName !== null) opts.push({ t: target, label: `@${dmName}`, title: `Direct message to ${dmName}` })
  return (
    <div className="conv-target" role="radiogroup" aria-label="Send to">
      <span className="conv-target__label" aria-hidden="true">
        To:
      </span>
      {opts.map((o) => {
        const on = o.t.kind === target.kind
        return (
          <button
            key={o.t.kind}
            type="button"
            role="radio"
            aria-checked={on}
            className="conv-target__item"
            title={o.title}
            onClick={() => setUi({ chatTarget: o.t })}
          >
            {o.label}
          </button>
        )
      })}
      {target.kind === 'user' ? (
        <button type="button" className="conv-target__clear" aria-label="Stop direct message" onClick={() => setUi({ chatTarget: { kind: 'channel' } })}>
          <Glyph name="close" size={12} />
        </button>
      ) : null}
    </div>
  )
}

function mentions(text: string, name: string): boolean {
  if (!name) return false
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${escaped}($|[^\\p{L}\\p{N}])`, 'iu').test(text)
}

/** True when this line follows the same author closely enough to tuck under it. */
function isGrouped(lines: readonly ChatLine[], i: number): boolean {
  const cur = lines[i]
  const prev = lines[i - 1]
  if (!cur || !prev || cur.scope === 'system' || prev.scope === 'system') return false
  if (cur.scope !== prev.scope || cur.targetId !== prev.targetId || cur.fromSession !== prev.fromSession) return false
  return cur.at - prev.at < 5 * 60 * 1000
}

const Message = memo(function Message({ line, grouped, mention }: { line: ChatLine; grouped: boolean; mention: boolean }) {
  const targetLabel = useApp((s) => {
    if (line.scope === 'direct') {
      const other = line.targetId !== undefined ? s.users.get(line.targetId)?.name : undefined
      return line.fromSession === s.session ? `→ @${other ?? 'someone'}` : '→ you'
    }
    if (line.scope === 'tree') return `→ #${s.channels.get(line.targetId ?? -1)?.name ?? '?'} tree`
    return ''
  })
  const avatarHash = useApp((s) => s.users.get(line.fromSession)?.avatarHash)

  if (line.scope === 'system') {
    return (
      <div className={`conv-msg is-system${line.welcome ? ' is-welcome' : ''}`}>
        {line.welcome ? <div className="conv-msg__welcome">Welcome message</div> : null}
        <Markdown text={line.text} />
      </div>
    )
  }
  const cls = ['conv-msg']
  if (grouped) cls.push('is-grouped')
  if (line.scope === 'direct') cls.push('is-direct')
  if (mention) cls.push('is-mention')
  return (
    <div className={cls.join(' ')}>
      {grouped ? null : <Avatar name={line.from} session={line.fromSession} avatarHash={avatarHash} speaking={false} />}
      <div className="conv-msg__body">
        {grouped ? null : (
          <div className="conv-msg__meta">
            <span className="conv-msg__author">{line.from}</span>
            <span className="conv-msg__time">{new Date(line.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
            {targetLabel ? <span className="conv-msg__scope">{targetLabel}</span> : null}
          </div>
        )}
        {line.text ? <Markdown text={line.text} className="conv-msg__text" /> : null}
        {line.attachments?.length ? (
          <div className="conv-msg__attachments">
            {line.attachments.map((h, i) => (
              <Attachment key={i} hash={h} photo={photoKey(line.id, i)} from={line.from} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
})

function Attachment({ hash, photo, from }: { hash: Uint8Array; photo: string; from: string }) {
  const [attempt, setAttempt] = useState(0)
  const blob = useBlob(hash, attempt)
  const key = hex(hash)
  const cancelled = useCancelled(key)
  if (cancelled) return <CancelledTransfer from={from} onRetry={() => setAttempt((n) => n + 1)} />
  if (blob === null) return <ReceivingTransfer hash={hash} hex={key} from={from} />
  if (blob === 'error') return <span className="conv-attachment is-error">Attachment unavailable</span>
  // fetchBlob only keeps raster image types (safeBlobType); anything else is
  // application/octet-stream, offered as a download, never as a page.
  if (/^image\/(png|jpeg|gif|webp)$/.test(blob.type)) {
    const name = photoFileName(hash, blob.type)
    // A plain click opens the photo viewer; a modified or middle click still
    // opens the picture in a tab.
    return (
      <figure className="conv-photo">
        <a
          className="conv-attachment is-image conv-photo__open"
          href={blob.url}
          target="_blank"
          rel="noopener noreferrer"
          data-photo-key={photo}
          aria-label={`${name}: open in the photo viewer`}
          title="Open in the photo viewer"
          onClick={(e) => {
            if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
            e.preventDefault()
            openPhoto(photo)
          }}
        >
          <img src={blob.url} alt="" loading="lazy" />
        </a>
        <figcaption className="conv-photo__caption">
          {name} · {sizeLabel(blob.size)}
        </figcaption>
      </figure>
    )
  }
  return (
    <a className="conv-attachment" href={blob.url} download="attachment">
      Download attachment
    </a>
  )
}

/** A short beep for messages that arrive while the tab is hidden. */
function useNotifySound(lines: readonly ChatLine[], enabled: boolean, self: number | null) {
  const last = useRef(0)
  useEffect(() => {
    const newest = lines[lines.length - 1]
    if (!newest || newest.id <= last.current) return
    const first = last.current === 0
    last.current = newest.id
    if (first || !enabled || newest.scope === 'system' || newest.fromSession === self) return
    if (typeof document === 'undefined' || document.visibilityState === 'visible') return
    try {
      beep()
    } catch {
      // No audio output: the message is still there.
    }
  }, [lines, enabled, self])
}
