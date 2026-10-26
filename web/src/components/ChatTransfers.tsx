// Pictures moving through the chat, drawn inline in the log (not in a
// window), after the design's file transfers (Controls board):
//
//   - SendingTransfers: one item per message being sent, like the design's
//     "Copying 24 items (1.2 GB)": where it goes and the time left, the
//     green Vista bar, bytes, speed and percent, and Cancel. Once the bytes
//     are out it waits for the server ("Waiting for the server to take
//     it…"), then the item is replaced by the message. A failure turns the
//     bar red, says why, and offers Try again and Dismiss.
//   - ReceivingTransfer: in place of a message's picture while it downloads,
//     like the design's receiving window: "Receiving <image> from <name>", a
//     small two-monitor animation, the bar, bytes and speed, and Cancel; the
//     picture replaces it when it arrives.
//
// The progress is the transport's (state/transfers.ts, net/blobs.ts): an
// upload counts the bytes the stream has taken, a download the bytes read.

import { useEffect, useState, type MouseEvent } from 'react'
import { cancelBlob } from './Avatar'
import { photoFileName } from './photo/photoModel'
import { percent, progressDetail, receivingTitle, remainingLabel, sendingTitle } from './transferModel'
import { cancelSending, retrySending, useIncoming, useOutgoing, type OutgoingTransfer } from '../state/transfers'

/**
 * The item's buttons leave the focus where it is: on a phone, the message
 * field losing it closes the on-screen keyboard and the layout jumps under
 * the pointer before the click lands.
 */
const keepFocus = (e: MouseEvent) => e.preventDefault()

/** Re-render about twice a second while `on` (the speed and time left move with the clock). */
function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [on])
  return now
}

function Bar({ value, label, tone, indeterminate = false }: { value: number; label: string; tone?: 'error'; indeterminate?: boolean }) {
  const cls = ['v-progress', 'conv-transfer__bar']
  if (tone === 'error') cls.push('v-progress--error')
  if (indeterminate) cls.push('v-progress--indeterminate')
  return (
    <div
      className={cls.join(' ')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(indeterminate ? {} : { 'aria-valuenow': value })}
    >
      <div className="v-progress__fill" style={indeterminate ? undefined : { width: `${value}%` }} />
    </div>
  )
}

export function SendingTransfers() {
  const list = useOutgoing()
  if (!list.length) return null
  return (
    <>
      {list.map((t) => (
        <SendingItem key={t.id} t={t} />
      ))}
    </>
  )
}

function SendingItem({ t }: { t: OutgoingTransfer }) {
  const running = t.phase !== 'failed'
  const now = useTick(running)
  const elapsed = Math.max(0, now - t.startedAt)
  const pct = percent(t.done, t.total)
  const title = sendingTitle(t.names, t.total)
  const failed = t.phase === 'failed'
  const waiting = !failed && (t.phase === 'posting' || t.done >= t.total)
  const sub = failed ? `Not sent to ${t.to}: ${t.error ?? 'the upload failed.'}` : t.phase === 'posting' ? `To ${t.to} · Sending the message…` : `To ${t.to} · ${remainingLabel(t.done, t.total, elapsed)}`
  return (
    <div className={`conv-transfer is-out${failed ? ' is-failed' : ''}`} role="group" aria-label={title} data-transfer="send" data-transfer-phase={t.phase}>
      <div className="conv-transfer__title">{title}</div>
      <div className="conv-transfer__sub" aria-live="polite">
        {sub}
      </div>
      <Bar value={failed ? Math.max(pct, 100) : pct} label="Sending progress" {...(failed ? { tone: 'error' as const } : {})} indeterminate={waiting && t.phase === 'posting'} />
      <div className="conv-transfer__foot">
        <span className="conv-transfer__detail">
          {failed ? `${pct}% sent` : `${progressDetail(t.done, t.total, elapsed)} · ${pct}%`}
        </span>
        {failed ? (
          <>
            <button type="button" className="v-btn" onMouseDown={keepFocus} onClick={() => retrySending(t.id)}>
              Try again
            </button>
            <button type="button" className="v-btn" onMouseDown={keepFocus} onClick={() => cancelSending(t.id)}>
              Dismiss
            </button>
          </>
        ) : (
          <button type="button" className="v-btn" onMouseDown={keepFocus} disabled={t.phase === 'posting'} aria-label={`Cancel sending ${t.names.length === 1 ? t.names[0] : `${t.names.length} images`}`} onClick={() => cancelSending(t.id)}>
            Cancel
          </button>
        )}
      </div>
    </div>
  )
}

/** The design's two monitors with packets running between them, small. */
function Monitors({ running }: { running: boolean }) {
  return (
    <div className={`conv-transfer__stage${running ? ' is-running' : ''}`} aria-hidden="true">
      <Monitor />
      <span className="conv-transfer__wire" />
      {running ? (
        <>
          <span className="conv-transfer__pkt" />
          <span className="conv-transfer__pkt p2" />
          <span className="conv-transfer__pkt p3" />
        </>
      ) : null}
      <Monitor />
    </div>
  )
}

function Monitor() {
  return (
    <svg className="conv-transfer__monitor" width="40" height="36" viewBox="0 0 60 54">
      <rect x="4" y="3" width="52" height="34" rx="3" fill="#22323f" stroke="#0e161c" />
      <rect x="8" y="7" width="44" height="26" fill="#3c8fd6" />
      <path d="M8 7h44v10C38 13 22 15 8 22z" fill="#6fb8ef" />
      <path d="M22 37h16l3 8H19z" fill="#a9b3bb" />
      <rect x="14" y="45" width="32" height="4" rx="2" fill="#cfd6db" stroke="#8a959d" />
    </svg>
  )
}

/** A picture on its way to you: replaced by the picture when it arrives. */
export function ReceivingTransfer({ hash, hex, from }: { hash: Uint8Array; hex: string; from: string }) {
  const p = useIncoming(hex)
  const now = useTick(true)
  const name = p?.mime ? photoFileName(hash, p.mime) : null
  const title = receivingTitle(name, from)
  const known = !!p && p.total > 0
  const pct = known ? percent(p.done, p.total) : 0
  const elapsed = p ? Math.max(0, now - p.startedAt) : 0
  return (
    <div className="conv-transfer is-in" role="group" aria-label={title} data-transfer="receive">
      <div className="conv-transfer__title">{title}</div>
      <Monitors running />
      <div className="conv-transfer__ends">
        <span>{from}</span>
        <span>You</span>
      </div>
      <Bar value={pct} label="Download progress" indeterminate={!known} />
      <div className="conv-transfer__foot">
        <span className="conv-transfer__detail">{known ? `${progressDetail(p.done, p.total, elapsed)} · ${pct}%` : 'Waiting for the server…'}</span>
        <button type="button" className="v-btn" onMouseDown={keepFocus} aria-label={`Cancel receiving ${name ?? 'the picture'}`} onClick={() => cancelBlob(hash)}>
          Cancel
        </button>
      </div>
    </div>
  )
}

/** A download you cancelled: say so and offer it again. */
export function CancelledTransfer({ from, onRetry }: { from: string; onRetry: () => void }) {
  return (
    <div className="conv-transfer is-in is-cancelled" role="group" aria-label={`Picture from ${from} not downloaded`} data-transfer="cancelled">
      <div className="conv-transfer__sub">You cancelled this picture from {from}.</div>
      <div className="conv-transfer__foot">
        <span className="conv-transfer__detail" />
        <button type="button" className="v-btn" onMouseDown={keepFocus} onClick={onRetry}>
          Download
        </button>
      </div>
    </div>
  )
}
