import { describe, expect, it } from 'vitest'
import { acceleratorFromKey, acceleratorLabel, electronKey, isAccelerator, typesText } from './accelerator'

describe('acceleratorFromKey', () => {
  it('records modifiers, then the key', () => {
    expect(acceleratorFromKey({ code: 'Space', ctrlKey: true, shiftKey: true }, 'linux')).toBe('Control+Shift+Space')
    expect(acceleratorFromKey({ code: 'F13' }, 'win32')).toBe('F13')
    expect(acceleratorFromKey({ code: 'KeyT', altKey: true }, 'linux')).toBe('Alt+T')
    expect(acceleratorFromKey({ code: 'Digit5', ctrlKey: true, altKey: true, shiftKey: true, metaKey: true }, 'linux')).toBe('Control+Alt+Shift+Super+5')
  })

  it('names the OS key per platform', () => {
    expect(acceleratorFromKey({ code: 'KeyP', metaKey: true }, 'darwin')).toBe('Command+P')
    expect(acceleratorFromKey({ code: 'KeyP', metaKey: true }, 'win32')).toBe('Super+P')
  })

  it('waits for a key: a modifier alone, or a key Electron has no name for, is null', () => {
    for (const code of ['ShiftLeft', 'ControlRight', 'AltLeft', 'MetaLeft', 'OSRight', 'AltGraph']) expect(acceleratorFromKey({ code, shiftKey: true }, 'linux')).toBeNull()
    expect(acceleratorFromKey({ code: 'IntlBackslash' }, 'linux')).toBeNull()
    expect(acceleratorFromKey({ code: '' }, 'linux')).toBeNull()
  })

  it('maps the named keys to Electron’s names', () => {
    expect(electronKey('ArrowUp')).toBe('Up')
    expect(electronKey('Numpad7')).toBe('num7')
    expect(electronKey('NumpadAdd')).toBe('numadd')
    expect(electronKey('CapsLock')).toBe('Capslock')
    expect(electronKey('Backquote')).toBe('`')
    expect(electronKey('MediaPlayPause')).toBe('MediaPlayPause')
    expect(electronKey('F24')).toBe('F24')
    expect(electronKey('F25')).toBeNull()
  })

  it('everything it records is a valid accelerator', () => {
    const codes = ['KeyA', 'Digit0', 'F1', 'F24', 'Space', 'Numpad3', 'NumpadDivide', 'Minus', 'Backslash', 'Quote', 'PageDown', 'AudioVolumeMute', 'Enter']
    for (const code of codes) {
      const acc = acceleratorFromKey({ code, ctrlKey: true, shiftKey: true }, 'linux')
      expect(isAccelerator(acc), `${code} -> ${acc}`).toBe(true)
    }
  })
})

describe('isAccelerator', () => {
  it('takes Electron’s spellings, any case', () => {
    expect(isAccelerator('CommandOrControl+Shift+Space')).toBe(true)
    expect(isAccelerator('CmdOrCtrl+Alt+K')).toBe(true)
    expect(isAccelerator('F13')).toBe(true)
    expect(isAccelerator('control+plus')).toBe(true)
  })

  it('refuses a lone modifier, repeats, unknown names and garbage', () => {
    expect(isAccelerator('Shift')).toBe(false)
    expect(isAccelerator('Control+Control+A')).toBe(false)
    expect(isAccelerator('Hyper+A')).toBe(false)
    expect(isAccelerator('A+B')).toBe(false)
    expect(isAccelerator('Control+')).toBe(false)
    expect(isAccelerator('')).toBe(false)
    expect(isAccelerator(null)).toBe(false)
    expect(isAccelerator('Control+' + 'A'.repeat(70))).toBe(false)
  })
})

describe('acceleratorLabel', () => {
  it('names keys the way the platform does', () => {
    expect(acceleratorLabel('Control+Shift+Space', 'linux')).toBe('Ctrl+Shift+Space')
    expect(acceleratorLabel('Super+F5', 'win32')).toBe('Win+F5')
    expect(acceleratorLabel('Super+F5', 'linux')).toBe('Super+F5')
    expect(acceleratorLabel('Command+Alt+P', 'darwin')).toBe('Cmd+Option+P')
    expect(acceleratorLabel('CommandOrControl+num5', 'win32')).toBe('Ctrl+Num 5')
    expect(acceleratorLabel('', 'linux')).toBe('none')
  })
})

describe('typesText', () => {
  it('is true for a character key with no modifier but Shift', () => {
    expect(typesText('Space')).toBe(true)
    expect(typesText('Shift+A')).toBe(true)
    expect(typesText('`')).toBe(true)
    expect(typesText('F13')).toBe(false)
    expect(typesText('Control+Space')).toBe(false)
    expect(typesText('Alt+A')).toBe(false)
  })
})
