// Notification sounds: the chat beep and the join/leave cues. Browsers cap
// live AudioContexts (Chromium at a handful), so a burst of them must not
// create one each: one context is shared and closed after a quiet spell.

export const BEEP_IDLE_CLOSE_MS = 30_000

let ctx: AudioContext | null = null
let idle: ReturnType<typeof setTimeout> | null = null

/** Plays the frequencies one after another, `step` seconds each. Throws when there is no audio output. */
function tones(freqs: readonly number[], step: number, level: number): void {
  if (!ctx || ctx.state === 'closed') ctx = new AudioContext()
  const c = ctx
  freqs.forEach((f, i) => {
    const at = c.currentTime + i * step
    const osc = c.createOscillator()
    const gain = c.createGain()
    osc.frequency.value = f
    gain.gain.setValueAtTime(level, at)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + step * 0.9)
    osc.connect(gain).connect(c.destination)
    osc.start(at)
    osc.stop(at + step)
  })
  if (idle !== null) clearTimeout(idle)
  idle = setTimeout(() => {
    idle = null
    if (ctx === c) ctx = null
    void c.close().catch(() => undefined)
  }, BEEP_IDLE_CLOSE_MS)
}

/** A short 880 Hz beep. Throws when there is no audio output. */
export function beep(): void {
  tones([880], 0.2, 0.08)
}

/** Someone entered (rising) or left (falling) your channel. Throws when there is no audio output. */
export function presenceChime(kind: 'join' | 'leave'): void {
  tones(kind === 'join' ? [587, 880] : [880, 587], 0.11, 0.06)
}
