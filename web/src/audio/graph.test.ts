// AudioGraph node lifetime with a fake Web Audio API: removed speakers and
// stopped captures must tell their processor to end, and a speaker released
// while the worklet modules load must not leave a node behind.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

class FakeNode {
  connect() {}
  disconnect() {}
}

class FakeGain extends FakeNode {
  readonly gain = { value: 1, setTargetAtTime() {} }
}

class FakePort {
  readonly sent: unknown[] = []
  closed = false
  postMessage(m: unknown) {
    this.sent.push(m)
  }
  close() {
    this.closed = true
  }
}

const nodes: FakeWorkletNode[] = []
class FakeWorkletNode extends FakeNode {
  readonly port = new FakePort()
  constructor(
    _ctx: unknown,
    readonly name: string,
    readonly options?: { channelCount?: number; processorOptions?: unknown },
  ) {
    super()
    nodes.push(this)
  }
}

const loading: (() => void)[] = []
const loadModule = () => {
  for (const r of loading.splice(0)) r()
}
class FakeContext {
  readonly destination = new FakeNode()
  readonly sampleRate = 48000
  readonly currentTime = 0
  readonly state = 'running'
  readonly audioWorklet = {
    addModule: () => new Promise<void>((r) => void loading.push(r)),
  }
  createGain() {
    return new FakeGain()
  }
  createMediaStreamDestination() {
    return Object.assign(new FakeNode(), { stream: {} })
  }
  resume() {
    return Promise.resolve()
  }
  close() {
    return Promise.resolve()
  }
}

beforeAll(() => {
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('MediaStream', class {})
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('AudioGraph', () => {
  it('disposes processors on removeSpeaker and stopCapture', async () => {
    const { AudioGraph } = await import('./graph')
    const g = new AudioGraph()
    loadModule()
    await g.ready
    const port = await g.addSpeaker(5, 'x')
    expect(port).not.toBeNull()
    const speaker = nodes.at(-1)!
    g.removeSpeaker(5)
    expect(speaker.port.sent).toEqual([{ t: 'dispose' }])

    await g.startCapture(new FakeNode() as unknown as AudioNode)
    const capture = nodes.at(-1)!
    g.stopCapture()
    expect(capture.port.sent).toEqual([{ t: 'dispose' }])
  })

  it('builds no node for a speaker released while the modules load', async () => {
    const { AudioGraph } = await import('./graph')
    const g = new AudioGraph()
    const before = nodes.length
    const p = g.addSpeaker(7)
    g.removeSpeaker(7)
    loadModule()
    expect(await p).toBeNull()
    expect(nodes.length).toBe(before)
    expect(g.speakerOutput(7)).toBeNull()

    // A later addSpeaker for the same session still works.
    expect(await g.addSpeaker(7)).not.toBeNull()
    expect(g.speakerOutput(7)).not.toBeNull()
  })

  it('keeps screen share audio apart from voice: own chain, own gain, own capture', async () => {
    const { AudioGraph, shareKey } = await import('./graph')
    const g = new AudioGraph()
    loadModule()
    await g.ready
    await g.addSpeaker(3, 'bob')
    expect(nodes.at(-1)!.options).toMatchObject({ outputChannelCount: [1], processorOptions: { session: 3, name: 'bob' } })
    await g.addSpeaker(shareKey(3), 'bob')
    // Share audio plays in stereo; voice stays mono.
    expect(nodes.at(-1)!.options).toMatchObject({ outputChannelCount: [2] })
    expect(nodes.at(-1)!.options?.processorOptions).toEqual({ session: 3, name: 'bob', share: true, channels: 2 })
    g.setLocal(shareKey(3), { volume: 0.5 })
    g.setLocal(3, { muted: true })
    expect(g.speakerGain(shareKey(3))).toBe(0.5)
    expect(g.speakerGain(3)).toBe(0)
    g.removeSpeaker(shareKey(3))
    expect(g.hasSpeaker(shareKey(3))).toBe(false)
    expect(g.hasSpeaker(3)).toBe(true)

    await g.startCapture(new FakeNode() as unknown as AudioNode)
    const mic = nodes.at(-1)!
    await g.startShareCapture(new FakeNode() as unknown as AudioNode, 2)
    const share = nodes.at(-1)!
    expect(share.options).toMatchObject({ channelCount: 2, processorOptions: { channels: 2 } })
    g.stopShareCapture()
    expect(share.port.sent).toEqual([{ t: 'dispose' }])
    expect(mic.port.sent).toEqual([])
  })

  it('applies an output device WebKit refuses outside a gesture on the next click, playing meanwhile', async () => {
    // Safari and WKWebView: no AudioContext.setSinkId, and HTMLMediaElement
    // .setSinkId rejects with NotAllowedError without a user gesture.
    const listeners = new Map<string, Set<() => void>>()
    const win = {
      addEventListener: (t: string, f: () => void) => {
        if (!listeners.has(t)) listeners.set(t, new Set())
        listeners.get(t)!.add(f)
      },
      removeEventListener: (t: string, f: () => void) => listeners.get(t)?.delete(f),
    }
    const fire = (t: string) => {
      for (const f of [...(listeners.get(t) ?? [])]) f()
    }
    let gesture = false
    const audio = {
      hidden: false,
      autoplay: false,
      srcObject: null as unknown,
      sinkId: '',
      plays: 0,
      setSinkId: vi.fn(async function (this: { sinkId: string }, id: string) {
        if (!gesture) throw Object.assign(new Error('A user gesture is required'), { name: 'NotAllowedError' })
        this.sinkId = id
      }),
      play: vi.fn(async function (this: { plays: number }) {
        this.plays++
      }),
      pause() {},
      remove() {},
    }
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', { createElement: () => audio, body: { appendChild() {} } })
    try {
      const { AudioGraph } = await import('./graph')
      const g = new AudioGraph()
      // Restoring the saved device with no gesture: no error, and the element plays (default device).
      await expect(g.setOutputDevice('speakers-2')).resolves.toBeUndefined()
      expect(audio.plays).toBe(1)
      expect(audio.sinkId).toBe('')
      expect(listeners.get('pointerdown')?.size).toBe(1)
      // The next click applies it, once.
      gesture = true
      fire('pointerdown')
      await Promise.resolve()
      expect(audio.sinkId).toBe('speakers-2')
      expect(listeners.get('pointerdown')?.size).toBe(0)
      expect(listeners.get('keydown')?.size).toBe(0)

      // A choice made later replaces a pending retry; close drops it.
      gesture = false
      await g.setOutputDevice('speakers-3')
      await g.setOutputDevice('speakers-4')
      expect(listeners.get('keydown')?.size).toBe(1)
      gesture = true
      fire('keydown')
      await Promise.resolve()
      expect(audio.sinkId).toBe('speakers-4')
      gesture = false
      await g.setOutputDevice('speakers-5')
      await g.close()
      expect(listeners.get('pointerdown')?.size).toBe(0)

      // Any other error still reaches the caller (after playing).
      const g2 = new AudioGraph()
      audio.setSinkId.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NotFoundError' }))
      await expect(g2.setOutputDevice('speakers-6')).rejects.toThrow('gone')
    } finally {
      vi.stubGlobal('window', undefined)
      vi.stubGlobal('document', undefined)
    }
  })
})
