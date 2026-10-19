// Wave 2 (agent 10: UI core) owns this file.
//
// Shown above the workspace while the engine is reconnecting after a lost
// session: why, when the next attempt is, and a way to skip the wait. The
// workspace underneath keeps showing the last known state.

import { useEffect, useState } from 'react'
import { useApp } from '../state/app'
import { useEngine } from '../state/engine'

export function ConnectionBanner() {
  const engine = useEngine()
  const status = useApp((s) => s.status)
  const [now, setNow] = useState(() => Date.now())
  const reconnecting = status.phase === 'reconnecting'

  useEffect(() => {
    if (!reconnecting) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [reconnecting])

  if (status.phase === 'reconnecting') {
    const secs = Math.max(0, Math.ceil((status.retryAt - now) / 1000))
    return (
      <div className="banner connection-banner is-warn" role="status" aria-live="polite">
        <span className="dot is-bad" aria-hidden="true" />
        <span className="spacer">
          <strong>Connection lost.</strong> {status.lastError.message}{' '}
          {secs > 0 ? `Retrying in ${secs} s (attempt ${status.attempt}).` : `Reconnecting (attempt ${status.attempt})…`}
        </span>
        <button className="button-quiet" type="button" onClick={() => engine.retryNow()}>
          Retry now
        </button>
      </div>
    )
  }
  if (status.phase !== 'connected' && status.phase !== 'idle' && status.phase !== 'unsupported') {
    // Connecting again after a reconnect gave up waiting: show progress.
    return (
      <div className="banner connection-banner" role="status" aria-live="polite">
        <span className="dot is-warn" aria-hidden="true" />
        <span className="spacer">Reconnecting…</span>
      </div>
    )
  }
  return null
}

/** Shown when the browser can hear but not send voice (no Opus encoder). */
export function ListenOnlyBanner({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="banner listen-only" role="status">
      <span className="dot is-warn" aria-hidden="true" />
      <span className="spacer">
        <strong>Listen only.</strong> This browser cannot encode Opus, so others will not hear you. Chat and listening work.
      </span>
      <button className="banner-close" type="button" aria-label="Dismiss" onClick={onDismiss}>
        ✕
      </button>
    </div>
  )
}

/** A transient error (a failed command). */
export function NoticeBanner({ message, onClose }: { message: string; onClose: () => void }) {
  useEffect(() => {
    const t = setTimeout(onClose, 8000)
    return () => clearTimeout(t)
  }, [message, onClose])
  return (
    <div className="banner is-error" role="alert">
      <span className="dot is-bad" aria-hidden="true" />
      <span className="spacer">{message}</span>
      <button className="banner-close" type="button" onClick={onClose} aria-label="Dismiss">
        ✕
      </button>
    </div>
  )
}
