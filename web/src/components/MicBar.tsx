// The yellow information bar above the conversation when the browser will
// not give us the microphone (refused or dismissed, no device, or one held
// by another app): the design's sentence ("The browser has not granted
// microphone access."), how to fix it, and Try again, which asks for the
// microphone again. It goes once the microphone opens, by Try again or by
// itself when the site's permission changes to allowed (the engine follows
// navigator.permissions where the browser has it). Listening and chat go on
// while it shows.

import { micBarText } from '../audio/micModel'
import { useEngine } from '../state/engine'
import { useMic } from '../state/stats'
import { useTheme } from '../settings/theme'

export function MicBar({ phone = false }: { phone?: boolean }) {
  const engine = useEngine()
  const mic = useMic()
  const theme = useTheme()
  const t = micBarText(mic, { phone })
  if (!t) return null
  return (
    <div className={`v-${theme} conv-info conv-info--mic mic-bar`} role="alert" data-mic-bar={mic.problem}>
      <span className="conv-info__icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16">
          <path d="M8 1.5l7 12.5H1z" fill="#f6c932" stroke="#a37b00" strokeWidth="1" strokeLinejoin="round" />
          <path d="M8 6v3.6M8 11.6h.01" stroke="#3b2c00" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </span>
      <span className="conv-info__text">
        <strong>{t.lead}</strong> {t.help}
      </span>
      <button className="v-btn" type="button" disabled={t.busy} aria-busy={t.busy || undefined} onClick={() => engine.retryMic()}>
        {t.busy ? 'Asking…' : 'Try again'}
      </button>
    </div>
  )
}
