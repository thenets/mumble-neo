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
})
