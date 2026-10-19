// The chat notification beep. Browsers cap live AudioContexts (Chromium at
// a handful), so a burst of messages must not create one each: one context
// is shared and closed after a quiet spell.

export const BEEP_IDLE_CLOSE_MS = 30_000

let ctx: AudioContext | null = null
let idle: ReturnType<typeof setTimeout> | null = null

/** A short 880 Hz beep. Throws when there is no audio output. */
export function beep(): void {
  if (!ctx || ctx.state === 'closed') ctx = new AudioContext()
  const c = ctx
  const osc = c.createOscillator()
  const gain = c.createGain()
  osc.frequency.value = 880
  gain.gain.setValueAtTime(0.08, c.currentTime)
  gain.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.18)
  osc.connect(gain).connect(c.destination)
  osc.start()
  osc.stop(c.currentTime + 0.2)
  if (idle !== null) clearTimeout(idle)
  idle = setTimeout(() => {
    idle = null
    if (ctx === c) ctx = null
    void c.close().catch(() => undefined)
  }, BEEP_IDLE_CLOSE_MS)
}
