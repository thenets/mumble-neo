import { describe, expect, it, vi } from 'vitest'
import type { TransmitState } from '../contracts/engine'
import { Hotkeys, isTyping, keyLabel, type HotkeyConfig, type KeyLike } from './hotkeys'

function setup(config: Partial<HotkeyConfig> = {}, enabled = true) {
  const sent: TransmitState[] = []
  const actions = {
    setTransmit: (t: TransmitState) => sent.push(t),
    toggleMute: vi.fn(),
    toggleDeaf: vi.fn(),
    enabled: () => enabled,
  }
  const hk = new Hotkeys(actions, { micMode: 'ptt', pttKey: 'Space', bindings: [], ...config })
  return { hk, sent, actions }
}

const key = (code: string, extra: Partial<KeyLike> = {}): KeyLike => ({ code, preventDefault: vi.fn(), ...extra })
const input = { tagName: 'INPUT', type: 'text' }

describe('hotkeys', () => {
  it('push-to-talk holds while the key is down, ignoring auto-repeat', () => {
    const { hk, sent } = setup()
    const down = key('Space')
    expect(hk.keydown(down)).toBe(true)
    expect(down.preventDefault).toHaveBeenCalled()
    hk.keydown(key('Space', { repeat: true }))
    hk.keyup(key('Space'))
    expect(sent).toEqual([
      { pttDown: true, target: 0 },
      { pttDown: false, target: 0 },
    ])
  })

  it('the PTT key does nothing in voice-activity mode', () => {
    const { hk, sent } = setup({ micMode: 'vad' })
    expect(hk.keydown(key('Space'))).toBe(false)
    expect(sent).toEqual([])
  })

  it('M and D toggle mute and deafen, but not with modifiers or while typing', () => {
    const { hk, actions } = setup()
    hk.keydown(key('KeyM'))
    hk.keydown(key('KeyD'))
    hk.keydown(key('KeyM', { ctrlKey: true }))
    hk.keydown(key('KeyM', { target: input }))
    hk.keydown(key('KeyD', { repeat: true }))
    expect(actions.toggleMute).toHaveBeenCalledTimes(1)
    expect(actions.toggleDeaf).toHaveBeenCalledTimes(1)
  })

  it('ignores keys pressed while typing, so Space still types in the chat', () => {
    const { hk, sent } = setup()
    const e = key('Space', { target: input })
    expect(hk.keydown(e)).toBe(false)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    // A checkbox is not typing.
    expect(hk.keydown(key('Space', { target: { tagName: 'INPUT', type: 'checkbox' } }))).toBe(true)
  })

  it('releases a key held before focus moved into a field', () => {
    const { hk, sent } = setup()
    hk.keydown(key('Space'))
    hk.keyup(key('Space', { target: input }))
    expect(sent[sent.length - 1]).toEqual({ pttDown: false, target: 0 })
  })

  it('whisper/shout bindings transmit to their target in any mode; the latest held wins', () => {
    const { hk, sent } = setup({
      micMode: 'vad',
      bindings: [
        { id: 3, key: 'KeyF' },
        { id: 7, key: 'KeyG' },
      ],
    })
    hk.keydown(key('KeyF'))
    hk.keydown(key('KeyG'))
    hk.keyup(key('KeyG'))
    hk.keyup(key('KeyF'))
    expect(sent).toEqual([
      { pttDown: true, target: 3 },
      { pttDown: true, target: 7 },
      { pttDown: true, target: 3 },
      { pttDown: false, target: 0 },
    ])
  })

  it('releasing a binding while PTT is held falls back to normal talk', () => {
    const { hk, sent } = setup({ bindings: [{ id: 2, key: 'KeyF' }] })
    hk.keydown(key('Space'))
    hk.keydown(key('KeyF'))
    hk.keyup(key('KeyF'))
    expect(sent).toEqual([
      { pttDown: true, target: 0 },
      { pttDown: true, target: 2 },
      { pttDown: true, target: 0 },
    ])
  })

  it('a latched target (Whisper menu) takes normal talk without opening the mic; a held binding still wins', () => {
    const { hk, sent } = setup({ bindings: [{ id: 2, key: 'KeyF' }] })
    hk.latch(5)
    hk.keydown(key('Space'))
    hk.keydown(key('KeyF'))
    hk.keyup(key('KeyF'))
    hk.keyup(key('Space'))
    hk.releaseAll()
    hk.latch(0)
    expect(sent).toEqual([
      { pttDown: false, target: 5 },
      { pttDown: true, target: 5 },
      { pttDown: true, target: 2 },
      { pttDown: true, target: 5 },
      { pttDown: false, target: 5 },
      { pttDown: false, target: 0 },
    ])
  })

  it('a binding on M takes precedence over mute', () => {
    const { hk, sent, actions } = setup({ bindings: [{ id: 1, key: 'KeyM' }] })
    hk.keydown(key('KeyM'))
    expect(actions.toggleMute).not.toHaveBeenCalled()
    expect(sent).toEqual([{ pttDown: true, target: 1 }])
  })

  it('releaseAll (blur, hidden tab) lets go of everything once', () => {
    const { hk, sent } = setup({ bindings: [{ id: 4, key: 'KeyF' }] })
    hk.keydown(key('Space'))
    hk.keydown(key('KeyF'))
    hk.releaseAll()
    hk.releaseAll()
    expect(sent[sent.length - 1]).toEqual({ pttDown: false, target: 0 })
    expect(sent).toHaveLength(3)
    expect(hk.state()).toEqual({ pttDown: false, target: 0 })
  })

  it('reconfiguring drops keys that stopped being transmit keys', () => {
    const { hk, sent } = setup()
    hk.keydown(key('Space'))
    hk.configure({ micMode: 'vad', pttKey: 'Space', bindings: [] })
    expect(sent[sent.length - 1]).toEqual({ pttDown: false, target: 0 })
  })

  it('does nothing while disabled', () => {
    const { hk, sent, actions } = setup({}, false)
    hk.keydown(key('Space'))
    hk.keydown(key('KeyM'))
    expect(sent).toEqual([])
    expect(actions.toggleMute).not.toHaveBeenCalled()
  })

  it('classifies typing targets and labels keys', () => {
    expect(isTyping({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isTyping({ tagName: 'INPUT', type: 'range' })).toBe(false)
    expect(isTyping({ tagName: 'BUTTON' })).toBe(false)
    expect(isTyping(null)).toBe(false)
    expect(keyLabel('KeyF')).toBe('F')
    expect(keyLabel('ShiftLeft')).toBe('Left Shift')
    expect(keyLabel('ControlRight')).toBe('Right Ctrl')
    expect(keyLabel('')).toBe('none')
  })
})
