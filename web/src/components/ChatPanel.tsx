// Chat: the log (scrolled to the bottom unless the reader has scrolled up,
// because yanking the view down is the classic chat bug) and the composer,
// which sends to your channel, your channel's whole tree, or one user.
// Message text is the sanitised Markdown subset; attachments are blobs
// fetched through the engine.

import { memo, useEffect, useRef, useState } from 'react'
import { Perm, type ChatLine } from '../contracts/domain'
import type { TextCommand } from '../contracts/commands'
import { can, dispatch, selfUser, useApp } from '../state/app'
import { run, useEngine } from '../state/engine'
import { setUi, useUi, type ChatTarget } from '../state/ui'
import { useSetting } from '../settings/useSettings'
import { Avatar, blobInfo } from './Avatar'
import { Markdown } from './dialogs/markdown'
import { toast } from './Toast'

export function ChatPanel() {
  const engine = useEngine()
  const lines = useApp((s) => s.chat)
  const connected = useApp((s) => s.status.phase === 'connected')
  const self = useApp(selfUser)
  const channelName = useApp((s) => (self ? (s.channels.get(self.channel)?.name ?? '') : ''))
  const target = useUi((s) => s.chatTarget)
  const dmUser = useApp((s) => (target.kind === 'user' ? (s.users.get(target.session) ?? null) : null))
  const canText = useApp((s) => (self ? can(s, self.channel, Perm.TextMessage) : false))
  const maxLength = useApp((s) => s.config?.textMessageLength || 5000)
  const groupMessages = useSetting('groupMessages')
  const sendKey = useSetting('sendKey')
  const highlight = useSetting('highlightMentions')
  const notify = useSetting('notifySound')
  const names = useApp((s) => (s.session === null ? null : (s.users.get(s.session)?.name ?? null)))

  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const [draft, setDraft] = useState('')

  // A direct-message target that left falls back to the channel.
  useEffect(() => {
    if (target.kind === 'user' && !dmUser) setUi({ chatTarget: { kind: 'channel' } })
  }, [target, dmUser])

  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight
  }, [lines])

  useNotifySound(lines, notify, self?.session ?? null)

  const placeholder =
    target.kind === 'user' ? `Message @${dmUser?.name ?? ''}` : target.kind === 'tree' ? `Message #${channelName} and its subchannels` : `Message #${channelName}`

  const send = () => {
    const text = draft.trim()
    if (!text || !self) return
    if (text.length > maxLength) {
      toast(`Messages are limited to ${maxLength} characters.`, { kind: 'error' })
      return
    }
    const cmd: TextCommand = { type: 'text', message: text }
    if (target.kind === 'user') cmd.sessions = [target.session]
    else if (target.kind === 'tree') cmd.trees = [self.channel]
    else cmd.channels = [self.channel]
    setDraft('')
    void run(engine, cmd).then((r) => {
      if (!r.ok) {
        setDraft(text)
        return
      }
      dispatch({
        type: 'chat',
        line: {
          from: self.name,
          fromSession: self.session,
          text,
          scope: target.kind === 'user' ? 'direct' : target.kind,
          targetId: target.kind === 'user' ? target.session : self.channel,
          at: Date.now(),
        },
      })
    })
  }

  return (
    <div className="main-body">
      <div
        className="chat"
        ref={scrollRef}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {lines.length === 0 ? (
          <div className="chat-empty">
            <h2>Welcome to Mumble Neo</h2>
            <p>Pick a channel on the left to join it, and say something. Right-click anyone for more.</p>
          </div>
        ) : (
          lines.map((line, i) => (
            <Message
              key={line.id}
              line={line}
              grouped={groupMessages && isGrouped(lines, i)}
              mention={highlight && names !== null && line.fromSession !== self?.session && mentions(line.text, names)}
            />
          ))
        )}
      </div>

      <div className="composer">
        <TargetPicker target={target} dmName={dmUser?.name ?? null} channelName={channelName} />
        <div className="composer-box">
          <input
            className="composer-input"
            placeholder={placeholder}
            disabled={!connected || !canText}
            aria-label="Message"
            value={draft}
            maxLength={maxLength}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.key !== 'Enter') return
              const mod = e.ctrlKey || e.metaKey
              if (sendKey === 'ctrl-enter' ? !mod : mod) return
              e.preventDefault()
              send()
            }}
          />
        </div>
      </div>
    </div>
  )
}

function TargetPicker({ target, dmName, channelName }: { target: ChatTarget; dmName: string | null; channelName: string }) {
  const opts: { t: ChatTarget; label: string; title: string }[] = [
    { t: { kind: 'channel' }, label: `#${channelName}`, title: 'Send to your channel' },
    { t: { kind: 'tree' }, label: 'Tree', title: 'Send to your channel and every channel below it' },
  ]
  if (target.kind === 'user' && dmName !== null) opts.push({ t: target, label: `@${dmName}`, title: `Direct message to ${dmName}` })
  return (
    <div className="chat-target" role="radiogroup" aria-label="Send to">
      {opts.map((o) => {
        const on = o.t.kind === target.kind
        return (
          <button
            key={o.t.kind}
            type="button"
            role="radio"
            aria-checked={on}
            className={`chat-target-item${on ? ' is-active' : ''}`}
            title={o.title}
            onClick={() => setUi({ chatTarget: o.t })}
          >
            {o.label}
          </button>
        )
      })}
      {target.kind === 'user' ? (
        <button type="button" className="chat-target-clear" aria-label="Stop direct message" onClick={() => setUi({ chatTarget: { kind: 'channel' } })}>
          ✕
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
      <div className={`msg is-system${line.welcome ? ' is-welcome' : ''}`}>
        {line.welcome ? <div className="msg-welcome-label">Welcome message</div> : null}
        <Markdown text={line.text} />
      </div>
    )
  }
  const cls = ['msg']
  if (grouped) cls.push('is-grouped')
  if (line.scope === 'direct') cls.push('is-direct')
  if (mention) cls.push('is-mention')
  return (
    <div className={cls.join(' ')}>
      {grouped ? null : <Avatar name={line.from} session={line.fromSession} avatarHash={avatarHash} speaking={false} />}
      <div className="msg-body">
        {grouped ? null : (
          <div className="msg-meta">
            <span className="msg-author">{line.from}</span>
            <span className="msg-time">{new Date(line.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            {targetLabel ? <span className="msg-scope">{targetLabel}</span> : null}
          </div>
        )}
        <Markdown text={line.text} className="msg-text" />
        {line.attachments?.length ? (
          <div className="msg-attachments">
            {line.attachments.map((h, i) => (
              <Attachment key={i} hash={h} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
})

function Attachment({ hash }: { hash: Uint8Array }) {
  const engine = useEngine()
  const [state, setState] = useState<{ url: string; mime: string } | 'error' | null>(null)
  useEffect(() => {
    let live = true
    void blobInfo(engine, hash).then((b) => live && setState(b ? { url: b.url, mime: b.type } : 'error'))
    return () => {
      live = false
    }
  }, [engine, hash])
  if (state === null) return <span className="attachment is-loading">Loading attachment…</span>
  if (state === 'error') return <span className="attachment is-error">Attachment unavailable</span>
  // fetchBlob only keeps raster image types (safeBlobType); anything else is
  // application/octet-stream, offered as a download, never as a page.
  if (/^image\/(png|jpeg|gif|webp)$/.test(state.mime)) {
    return (
      <a className="attachment is-image" href={state.url} target="_blank" rel="noopener noreferrer">
        <img src={state.url} alt="Attachment" loading="lazy" />
      </a>
    )
  }
  return (
    <a className="attachment" href={state.url} download="attachment">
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
      const ctx = new AudioContext()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.frequency.value = 880
      gain.gain.setValueAtTime(0.08, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18)
      osc.connect(gain).connect(ctx.destination)
      osc.start()
      osc.stop(ctx.currentTime + 0.2)
      osc.onended = () => void ctx.close()
    } catch {
      // No audio output: the message is still there.
    }
  }, [lines, enabled, self])
}
