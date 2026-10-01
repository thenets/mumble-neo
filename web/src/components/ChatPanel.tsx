import { useEffect, useRef } from 'react'
import type { ChatLine } from '../net/protocol'
import { Avatar } from './Avatar'

interface Props {
  lines: ChatLine[]
  placeholder: string
  onSend: (text: string) => void
  disabled: boolean
}

/**
 * Chat, scrolled to the bottom unless the reader has scrolled up.
 *
 * Auto-scrolling unconditionally is the classic chat bug: you cannot read back
 * through history because the view keeps yanking itself down.
 */
export function ChatPanel({ lines, placeholder, onSend, disabled }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [lines])

  return (
    <div className="main-body">
      <div
        className="chat"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget
          // Within a few pixels counts as "at the bottom".
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {lines.length === 0 ? (
          <div className="chat-empty">
            <h2>Welcome to Mumble Neo</h2>
            <p>
              This is a browser client for Mumble. Pick a channel on the left and
              say something — audio is Opus, end to end, and never re-encoded.
            </p>
          </div>
        ) : (
          lines.map((line, i) => (
            <Message key={line.id} line={line} grouped={isGrouped(lines, i)} />
          ))
        )}
      </div>

      <div className="composer">
        <div className="composer-box">
          <input
            ref={inputRef}
            className="composer-input"
            placeholder={placeholder}
            disabled={disabled}
            aria-label="Message"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
              const value = e.currentTarget.value
              if (!value.trim()) return
              onSend(value)
              e.currentTarget.value = ''
            }}
          />
        </div>
      </div>
    </div>
  )
}

/** True when this line follows the same author closely enough to tuck under it. */
function isGrouped(lines: ChatLine[], i: number): boolean {
  const cur = lines[i]
  const prev = lines[i - 1]
  if (!cur || !prev) return false
  if (cur.scope !== 'channel' || prev.scope !== 'channel') return false
  if (cur.fromSession !== prev.fromSession) return false
  return cur.at - prev.at < 5 * 60 * 1000
}

function Message({ line, grouped }: { line: ChatLine; grouped: boolean }) {
  if (line.scope === 'system') {
    return <div className="msg is-system">{line.text}</div>
  }

  const target =
    line.scope === 'channel'
      ? `#${line.targetId ?? 0}`
      : line.scope === 'tree'
        ? `tree ${line.targetId}`
        : 'direct'

  return (
    <div className={`msg${grouped ? ' is-grouped' : ''}`}>
      {grouped ? null : <Avatar name={line.from} session={line.fromSession} />}
      <div className="msg-body">
        <div className="msg-meta">
          <span className="msg-author">{line.from}</span>
          <span className="msg-time">{new Date(line.at).toLocaleTimeString()}</span>
          {line.scope !== 'channel' ? <span className="msg-time">→ {target}</span> : null}
        </div>
        <div className="msg-text">{line.text}</div>
      </div>
    </div>
  )
}
