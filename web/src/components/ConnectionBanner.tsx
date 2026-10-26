// Vista information bars at the top of the conversation window. Shown while
// the engine is reconnecting after a lost session: why, when the next
// attempt is, and a way to skip the wait. The workspace underneath keeps
// showing the last known state.

import { useEffect, useState } from 'react'
import { useApp } from '../state/app'
import { useTheme } from '../settings/theme'
import { useEngine } from '../state/engine'
import { Glyph } from './convIcons'

export function ConnectionBanner() {
  const engine = useEngine()
  const status = useApp((s) => s.status)
  const theme = useTheme()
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
      <div className={`v-${theme} conv-info is-warn connection-banner`} role="status" aria-live="polite">
        <span className="v-orb v-orb--busy" aria-hidden="true" />
        <span className="conv-info__text">
          <strong>Connection lost.</strong> {status.lastError.message}{' '}
          {secs > 0 ? `Retrying in ${secs} s (attempt ${status.attempt}).` : `Reconnecting (attempt ${status.attempt})…`}
        </span>
        <button className="v-btn" type="button" onClick={() => engine.retryNow()}>
          Retry now
        </button>
      </div>
    )
  }
  if (status.phase !== 'connected' && status.phase !== 'idle' && status.phase !== 'unsupported') {
    // Connecting again after a reconnect gave up waiting: show progress.
    return (
      <div className={`v-${theme} conv-info connection-banner`} role="status" aria-live="polite">
        <span className="v-orb v-orb--away" aria-hidden="true" />
        <span className="conv-info__text">Reconnecting…</span>
      </div>
    )
  }
  return null
}

/** Shown when the browser can hear but not send voice (no Opus encoder). */
export function ListenOnlyBanner({ onDismiss }: { onDismiss: () => void }) {
  const theme = useTheme()
  return (
    <div className={`v-${theme} conv-info is-warn listen-only`} role="status">
      <span className="v-orb v-orb--away" aria-hidden="true" />
      <span className="conv-info__text">
        <strong>Listen only.</strong> This browser cannot encode Opus, so others will not hear you. Chat and listening work.
      </span>
      <button className="v-btn v-btn--icon conv-info__close" type="button" aria-label="Dismiss" onClick={onDismiss}>
        <Glyph name="close" />
      </button>
    </div>
  )
}
