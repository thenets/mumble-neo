// Keyboard control of the transmit path:
//   - the push-to-talk key (in the PTT modes) holds the gate open;
//   - a voice-target binding, held, transmits to VoiceTarget `id` (whisper /
//     shout) in any mic mode; the most recently pressed held binding wins;
//   - a target chosen in the Whisper menu (latch) takes your voice, in your
//     normal mic mode, until it is set back to 0; a held binding still wins;
//   - M toggles mute, D toggles deafen.
// Keys pressed while typing in a field are ignored (a key already held is
// still released). Everything held is released when the window loses focus
// or the tab is hidden, because the matching keyup will never arrive and a
// stuck PTT is an open microphone.
//
// The desktop app's global push-to-talk key (desktop/bridge.ts) is one more
// source, held or not (pushToTalk). It reaches the OS even while the window
// is unfocused, so blur and a hidden tab leave it alone; a disconnect
// releases it with everything else. With the window focused, the same key
// may arrive both ways at once: the mic is open while either holds it, and a
// change is sent only when the result changes, so the two never fight.

import type { TransmitState } from '../contracts/engine'
import type { MicMode } from '../settings/schema'

export interface HotkeyConfig {
  micMode: MicMode
  pttKey: string
  bindings: readonly { id: number; key: string }[]
}

export interface HotkeyActions {
  setTransmit(t: TransmitState): void
  toggleMute(): void
  toggleDeaf(): void
  /** Whether hotkeys apply right now (connected, workspace showing). */
  enabled(): boolean
  /**
   * Whether the desktop app's global key may open the mic (connected); a
   * dialog in this page does not stop it, the window may not even be in
   * front. Defaults to enabled().
   */
  globalEnabled?(): boolean
}

/** The parts of a KeyboardEvent the controller reads. */
export interface KeyLike {
  code: string
  repeat?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  target?: unknown
  preventDefault(): void
}

/** True when the event target takes text input. */
export function isTyping(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; type?: string } | null
  if (!el || typeof el !== 'object') return false
  if (el.isContentEditable) return true
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag !== 'INPUT') return false
  // Checkboxes, radios, sliders and buttons do not take text.
  return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file'].includes((el.type ?? 'text').toLowerCase())
}

export class Hotkeys {
  private config: HotkeyConfig
  /** Held transmit keys, in press order. */
  private held: string[] = []
  private sent: { pttDown: boolean; target: number } = { pttDown: false, target: 0 }
  /** The Whisper menu's choice: where voice goes while no binding is held (0: your channel). */
  private latched = 0
  /** The desktop app's global push-to-talk key is down. */
  private globalDown = false

  constructor(
    private readonly actions: HotkeyActions,
    config: HotkeyConfig,
  ) {
    this.config = config
  }

  configure(config: HotkeyConfig): void {
    this.config = config
    // A key that stopped being a transmit key must not stay held.
    this.held = this.held.filter((code) => this.isTransmitKey(code))
    if (config.micMode === 'vad') this.globalDown = false
    this.flush()
  }

  keydown(e: KeyLike): boolean {
    if (!this.actions.enabled()) return false
    const code = e.code
    if (this.isTransmitKey(code)) {
      if (this.held.includes(code)) {
        e.preventDefault()
        return true
      }
      if (isTyping(e.target)) return false
      e.preventDefault()
      this.held.push(code)
      this.flush()
      return true
    }
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return false
    if (code === 'KeyM') {
      e.preventDefault()
      this.actions.toggleMute()
      return true
    }
    if (code === 'KeyD') {
      e.preventDefault()
      this.actions.toggleDeaf()
      return true
    }
    return false
  }

  keyup(e: KeyLike): boolean {
    const i = this.held.indexOf(e.code)
    if (i < 0) return false
    e.preventDefault()
    this.held.splice(i, 1)
    this.flush()
    return true
  }

  /**
   * Send voice to VoiceTarget `target` (0: back to your channel) whenever no
   * binding key is held. It does not open the mic: the mic mode still decides
   * when you transmit.
   */
  latch(target: number): void {
    this.latched = target
    this.flush()
  }

  /**
   * The desktop app's global push-to-talk key went down or up (in a toggle
   * mode, each press flips it). Ignored outside the push-to-talk modes and,
   * when pressed, while globalEnabled() says no.
   */
  pushToTalk(down: boolean): void {
    if (down && (this.config.micMode === 'vad' || !(this.actions.globalEnabled ?? this.actions.enabled)())) return
    if (down === this.globalDown) return
    this.globalDown = down
    this.flush()
  }

  /** Release the keys held in this window (blur, hidden tab); the global key stays. */
  releaseKeys(): void {
    this.held = []
    this.flush()
  }

  /** Release everything held, the global key too (disconnect). */
  releaseAll(): void {
    this.held = []
    this.globalDown = false
    this.flush()
  }

  /** What is being sent now (tests). */
  state(): { pttDown: boolean; target: number } {
    return { ...this.sent }
  }

  private bindingFor(code: string) {
    return code ? this.config.bindings.find((b) => b.key === code) : undefined
  }

  private isPtt(code: string): boolean {
    return this.config.micMode !== 'vad' && code === this.config.pttKey
  }

  private isTransmitKey(code: string): boolean {
    return Boolean(code) && (this.bindingFor(code) !== undefined || this.isPtt(code))
  }

  private flush() {
    let target = 0
    for (let i = this.held.length - 1; i >= 0; i--) {
      const b = this.bindingFor(this.held[i]!)
      if (b) {
        target = b.id
        break
      }
    }
    // A held binding transmits like push-to-talk, whatever the mic mode.
    const pttDown = target !== 0 || this.held.some((c) => this.isPtt(c)) || (this.globalDown && this.config.micMode !== 'vad')
    if (target === 0) target = this.latched
    if (pttDown === this.sent.pttDown && target === this.sent.target) return
    this.sent = { pttDown, target }
    this.actions.setTransmit({ pttDown, target })
  }
}

/** Wire a controller to a window. Returns the detach function. */
export function attachHotkeys(win: Window, hotkeys: Hotkeys): () => void {
  const down = (e: KeyboardEvent) => void hotkeys.keydown(e)
  const up = (e: KeyboardEvent) => void hotkeys.keyup(e)
  const release = () => hotkeys.releaseKeys()
  const visibility = () => {
    if (win.document.visibilityState === 'hidden') hotkeys.releaseKeys()
  }
  win.addEventListener('keydown', down)
  win.addEventListener('keyup', up)
  win.addEventListener('blur', release)
  win.document.addEventListener('visibilitychange', visibility)
  return () => {
    win.removeEventListener('keydown', down)
    win.removeEventListener('keyup', up)
    win.removeEventListener('blur', release)
    win.document.removeEventListener('visibilitychange', visibility)
    hotkeys.releaseAll()
  }
}

/** "Space", "F", "Left Shift". */
export function keyLabel(code: string): string {
  if (!code) return 'none'
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`
  const side = code.endsWith('Left') ? 'Left ' : code.endsWith('Right') ? 'Right ' : ''
  const base = code.replace(/(Left|Right)$/, '')
  return side + (base === 'Control' ? 'Ctrl' : base)
}
