// The video lab (web/video-lab.html): the screen share pipeline looped back
// on one page, with a simulated server and network in the middle.
//
//   canvas (moving colour pattern) -> captureStream() -> VideoFrames
//     -> ShareEncoder -> 0x04 streams -> [bandwidth cap, latency, jitter]
//     -> "server": reads frames, rebuilds 0x14 headers, can reset a GOP
//     -> ShareManager (framing, validator, VideoDecoder) -> OffscreenCanvas
//
// reshape() changes the source canvas's size mid-run, as when the shared
// window is resized: the encoder letterboxes it into the declared size, then
// (unless the run was started with reshape: false) the lab shares again at
// the new shape, as the engine does on onReshape.
//
// mode picks the share mode as the engine does (fast: 30 fps on the frame
// clock, a paced viewer; quality: at most 5 fps); stallMs makes the network
// deliver in bursts, as a TCP path (the WebSocket relay) does when it stalls.
//
// In the real client the encoder and ShareManager live in the engine worker;
// here they run on the main thread, which exercises the same code. The page
// exposes window.__videoLab for lab-check.mjs.
//
// .tsx although it has no JSX: tsconfig.worker.json takes src/video/**/*.ts,
// and this file is DOM code, so the extension keeps it in the app project
// only.

import type { ScreenShareInfo } from '../../contracts/domain'
import { FrameReader } from '../../net/framing'
import { QueuedSendStream, type VideoRecvStream, type VideoSendStream } from '../../net/transport'
import type { ShareMode } from '../../contracts/engine'
import { SCALE_STEPS, ShareEncoder, VP9_CODEC, fitDims, modeFramerate, type RateState, type ShareEncoderStats } from '../encoder'
import { encodeVideoChunk, encodeVideoDownHeader, readVideoChunk, readVideoUpHeader } from '../framing'
import { ShareManager, type ViewerDebug } from '../viewers'

const SENDER = 1

export interface LabOptions {
  width: number
  height: number
  fps: number
  /** Encoder ceiling, bits/s. */
  bitrate: number
  /** Simulated uplink, bits/s (0 = unlimited). */
  bandwidth: number
  /** Add a block of per-frame noise to the source (heavy content). */
  noise?: boolean
  latencyMs: number
  jitterMs: number
  /** Deliver in bursts: nothing arrives until the next multiple of stallMs (0: off). */
  stallMs?: number
  /** Share again at a settled new source shape (default true). */
  reshape?: boolean
  /** Default 'fast'. */
  mode?: ShareMode
}

export interface LabState {
  running: boolean
  capture: 'track-processor' | 'canvas-frames'
  framesCaptured: number
  encoder: ShareEncoderStats | null
  viewer: ViewerDebug | null
  shareId: number
  /** Declared size of the live share. */
  width: number
  height: number
  gops: number
  gopResets: number
  restarts: number
  /** Restarts for a new source shape. */
  reshapes: number
  /** Frames drawn on the output canvas, with the time of each (ms), last 300. */
  renderTimes: number[]
  errors: string[]
  mode: ShareMode
  /** Declared frame rate of the live share. */
  framerate: number
}

type Injection = 'random' | 'empty' | 'profile1' | 'wrong-size' | 'truncated' | 'delta-as-key' | 'key-without-k' | 'valid-key'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Four quadrant colours (sampled by the check) and a moving bar along the middle. */
const QUADS: [number, number, number][] = [
  [220, 40, 40],
  [40, 200, 60],
  [40, 70, 220],
  [230, 210, 40],
]

function readOptions(): LabOptions {
  const num = (id: string) => Number($<HTMLInputElement>(id).value)
  return {
    width: num('width'),
    height: num('height'),
    fps: num('fps'),
    bitrate: num('bitrate') * 1000,
    bandwidth: num('bandwidth') * 1000,
    latencyMs: num('latency'),
    jitterMs: num('jitter'),
    stallMs: num('stall'),
    mode: $<HTMLSelectElement>('mode').value === 'quality' ? 'quality' : 'fast',
  }
}

function writeOptions(o: Partial<LabOptions>): void {
  const set = (id: string, v: number | undefined) => {
    if (v === undefined) return
    const el = $<HTMLInputElement>(id)
    el.value = String(v)
    el.dispatchEvent(new Event('input'))
  }
  set('width', o.width)
  set('height', o.height)
  set('fps', o.fps)
  set('bitrate', o.bitrate === undefined ? undefined : o.bitrate / 1000)
  set('bandwidth', o.bandwidth === undefined ? undefined : o.bandwidth / 1000)
  set('latency', o.latencyMs)
  set('jitter', o.jitterMs)
  set('stall', o.stallMs)
  if (o.mode !== undefined) $<HTMLSelectElement>('mode').value = o.mode
}

/** One GOP stream through the simulated network and server. */
interface SimStream {
  down: ReadableStreamDefaultController<Uint8Array> | null
  dead: boolean
}

class Lab {
  state: LabState = Lab.blank()
  private opts: LabOptions = readOptions()
  private noise = false
  private src: HTMLCanvasElement = $<HTMLCanvasElement>('source')
  private encoder: ShareEncoder | null = null
  private manager: ShareManager | null = null
  private info: ScreenShareInfo | null = null
  private rate: RateState | undefined
  private nextShareId = 100
  private stops: (() => void)[] = []
  private streams: SimStream[] = []
  /** Last frames seen by the simulated server, for injections. */
  private lastKey: Uint8Array | null = null
  private lastDelta: Uint8Array | null = null
  /** When the uplink is free again (serialization at the simulated bandwidth). */
  private linkFreeAt = 0

  static blank(): LabState {
    return {
      running: false,
      capture: 'canvas-frames',
      framesCaptured: 0,
      encoder: null,
      viewer: null,
      shareId: 0,
      width: 0,
      height: 0,
      gops: 0,
      gopResets: 0,
      restarts: 0,
      reshapes: 0,
      renderTimes: [],
      errors: [],
      mode: 'fast',
      framerate: 0,
    }
  }

  async start(o: LabOptions = readOptions()): Promise<void> {
    if (this.state.running) this.stop()
    this.state = Lab.blank()
    this.state.running = true
    this.opts = o
    this.noise = o.noise ?? false
    this.rate = undefined
    this.src.width = o.width
    this.src.height = o.height
    this.drawSource(0)

    // A fresh output canvas each run (an OffscreenCanvas transfer is one-way).
    const holder = $<HTMLDivElement>('out-holder')
    holder.replaceChildren()
    const out = document.createElement('canvas')
    out.id = 'output'
    holder.appendChild(out)

    this.manager = new ShareManager({
      limits: () => ({ maxWidth: 1920, maxHeight: 1080, maxFrameBytes: 1 << 20 }),
      onError: (_s, e) => this.error(`viewer: ${e.message}`),
    })
    await this.restart()
    this.manager.attachCanvas(SENDER, out.transferControlToOffscreen())
    this.watchRendering()
    this.animate()
    this.capture()
  }

  /** ScreenShareStart, as the engine does it: a new share id, size and encoder. */
  private async restart(): Promise<void> {
    const o = this.opts
    const scale = SCALE_STEPS[this.rate?.scale ?? 0] ?? 1
    const dims = fitDims(o.width, o.height, 1920, 1080, scale)
    this.encoder?.close()
    const mode = o.mode ?? 'fast'
    // o.fps is the capture's rate; the server allows 30.
    const framerate = modeFramerate(mode, 30, o.fps)
    this.info = { shareId: this.nextShareId++, codec: VP9_CODEC, width: dims.width, height: dims.height, framerate, hasAudio: false, audioChannels: 0 }
    this.state.mode = mode
    this.state.framerate = framerate
    const m = this.manager!
    if (m.has(SENDER)) m.update(SENDER, this.info)
    else m.watch(SENDER, this.info)
    this.state.shareId = this.info.shareId
    this.state.width = dims.width
    this.state.height = dims.height
    this.encoder = new ShareEncoder({
      shareId: this.info.shareId,
      width: dims.width,
      height: dims.height,
      maxFps: framerate,
      maxBitrate: o.bitrate,
      mode,
      pacing: mode === 'fast' ? 'clock' : 'gate',
      ...(this.rate ? { rate: this.rate } : {}),
      openStream: (h, budget) => this.uplink(h, budget),
      onRescale: (rate) => {
        this.rate = rate
        this.state.restarts++
        void this.restart()
      },
      onReshape: (w, h) => {
        if (o.reshape === false) return
        this.opts = { ...this.opts, width: w, height: h }
        const next = fitDims(w, h, 1920, 1080, scale)
        if (next.width === dims.width && next.height === dims.height) return
        this.state.reshapes++
        void this.restart()
      },
      onError: (e) => this.error(`encoder: ${e.message}`),
    })
  }

  stop(): void {
    for (const s of this.stops.splice(0)) s()
    this.encoder?.close()
    this.encoder = null
    this.manager?.dispose()
    this.manager = null
    for (const s of this.streams) this.kill(s)
    this.streams = []
    this.state.running = false
  }

  /** The source changes size (and shape) mid-run. */
  reshape(width: number, height: number): void {
    this.src.width = width
    this.src.height = height
    this.drawSource(0)
  }

  /** Network settings that apply live. */
  retune(o: LabOptions): void {
    this.opts = { ...this.opts, bandwidth: o.bandwidth, latencyMs: o.latencyMs, jitterMs: o.jitterMs, stallMs: o.stallMs ?? 0 }
    if (o.noise !== undefined) this.noise = o.noise
  }

  // ─── source ─────────────────────────────────────────────────────────────

  private drawSource(t: number): void {
    const c = this.src
    const ctx = c.getContext('2d')!
    const w = c.width
    const h = c.height
    QUADS.forEach(([r, g, b], i) => {
      ctx.fillStyle = `rgb(${r},${g},${b})`
      ctx.fillRect((i % 2) * (w / 2), Math.floor(i / 2) * (h / 2), w / 2, h / 2)
    })
    // Motion: a band along the middle with a bar sweeping across it, and a frame counter.
    ctx.fillStyle = '#111'
    ctx.fillRect(0, h * 0.42, w, h * 0.16)
    const x = ((t / 2000) % 1) * w
    ctx.fillStyle = '#fff'
    ctx.fillRect(x - w * 0.05, h * 0.44, w * 0.1, h * 0.12)
    ctx.font = `${Math.round(h * 0.08)}px monospace`
    ctx.fillText(String(Math.floor(t / 33)), w * 0.02, h * 0.54)
    // Detail that changes every frame (like scrolling text): costs bitrate.
    if (this.noise) {
      const nw = Math.round(w * 0.16)
      const nh = Math.round(h * 0.16)
      const img = ctx.createImageData(nw, nh)
      const px = new Uint32Array(img.data.buffer)
      for (let i = 0; i < px.length; i++) px[i] = (Math.random() * 0xffffff) | 0xff000000
      ctx.putImageData(img, Math.round(w * 0.42), Math.round(h * 0.1))
    }
  }

  private animate(): void {
    let raf = 0
    const t0 = performance.now()
    const tick = () => {
      this.drawSource(performance.now() - t0)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    this.stops.push(() => cancelAnimationFrame(raf))
  }

  /** canvas.captureStream() through MediaStreamTrackProcessor, else VideoFrames off the canvas. */
  private capture(): void {
    const stream = this.src.captureStream(this.opts.fps)
    const track = stream.getVideoTracks()[0]!
    this.stops.push(() => track.stop())
    const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } })
      .MediaStreamTrackProcessor
    if (Processor) {
      this.state.capture = 'track-processor'
      const reader = new Processor({ track }).readable.getReader()
      this.stops.push(() => void reader.cancel().catch(() => undefined))
      void (async () => {
        for (;;) {
          const r = await reader.read().catch(() => ({ done: true as const, value: undefined }))
          if (r.done) return
          this.state.framesCaptured++
          if (this.encoder) this.encoder.offer(r.value)
          else r.value.close()
        }
      })()
      return
    }
    const timer = setInterval(() => {
      this.state.framesCaptured++
      const f = new VideoFrame(this.src, { timestamp: Math.round(performance.now() * 1000) })
      if (this.encoder) this.encoder.offer(f)
      else f.close()
    }, 1000 / this.opts.fps)
    this.stops.push(() => clearInterval(timer))
  }

  // ─── simulated network and server ───────────────────────────────────────

  /** A 0x04 stream: bytes leave at the simulated bandwidth (that is the backpressure). */
  private uplink(header: Uint8Array<ArrayBuffer>, budget: number): VideoSendStream {
    const s = new QueuedSendStream(budget)
    const sim: SimStream = { down: null, dead: false }
    this.streams.push(sim)
    if (this.streams.length > 8) this.streams.shift()
    const pipe = new TransformStream<Uint8Array, Uint8Array>()
    const w = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        const bw = this.opts.bandwidth
        if (bw > 0) {
          const now = performance.now()
          this.linkFreeAt = Math.max(now, this.linkFreeAt) + (chunk.length * 8000) / bw
          await sleep(this.linkFreeAt - now)
        }
        if (sim.dead) return // the server dropped this GOP for the viewer; the sender carries on
        const pw = pipe.writable.getWriter()
        await pw.write(chunk)
        pw.releaseLock()
      },
      close: async () => {
        await pipe.writable.close().catch(() => undefined)
      },
      abort: () => {
        // RESET_STREAM from the sender: the server drops the GOP.
        this.kill(sim)
        void pipe.writable.abort().catch(() => undefined)
      },
    })
    s.write(header)
    s.attach(w.getWriter())
    void this.serve(sim, pipe.readable)
    return s
  }

  /** The "server": parse the GOP stream and relay it on a 0x14 stream after latency + jitter. */
  private async serve(sim: SimStream, readable: ReadableStream<Uint8Array>): Promise<void> {
    const fr = new FrameReader(readable)
    // Delivery in stream order (QUIC streams are ordered): one queue, one timer.
    let deliverAt = 0
    const queue: { at: number; f: () => void }[] = []
    let timer: ReturnType<typeof setTimeout> | null = null
    const drain = () => {
      timer = null
      const now = performance.now()
      while (queue.length > 0 && queue[0]!.at <= now) queue.shift()!.f()
      if (queue.length > 0) timer = setTimeout(drain, queue[0]!.at - now)
    }
    const later = (f: () => void) => {
      const o = this.opts
      let at = performance.now() + o.latencyMs + Math.random() * o.jitterMs
      // A stalling TCP path: everything waits for the next burst.
      const stall = o.stallMs ?? 0
      if (stall > 0) at = Math.ceil(at / stall) * stall
      deliverAt = Math.max(deliverAt, at)
      queue.push({ at: deliverAt, f })
      if (timer === null) timer = setTimeout(drain, deliverAt - performance.now())
    }
    try {
      if ((await fr.readByte()) !== 0x04) return
      const h = await readVideoUpHeader(fr)
      this.state.gops++
      const down = new ReadableStream<Uint8Array>({
        start: (c) => {
          sim.down = c
        },
        cancel: () => {
          sim.dead = true
        },
      })
      const header = encodeVideoDownHeader({ sender: SENDER, shareId: h.shareId, gop: h.gop }).subarray(1)
      later(() => this.push(sim, header))
      const rs: VideoRecvStream = { reader: new FrameReader(down), cancel: () => void down.cancel().catch(() => undefined) }
      later(() => this.manager?.acceptStream(rs))
      for (;;) {
        const c = await readVideoChunk(fr)
        if (!c) break
        if (c.key) this.lastKey = c.data
        else this.lastDelta = c.data
        const bytes = encodeVideoChunk(c)
        later(() => this.push(sim, bytes))
      }
      later(() => {
        if (!sim.dead) sim.down?.close()
      })
    } catch {
      later(() => this.kill(sim))
    }
  }

  private push(sim: SimStream, b: Uint8Array): void {
    if (sim.dead || !sim.down) return
    try {
      sim.down.enqueue(b)
    } catch {
      sim.dead = true
    }
  }

  private kill(sim: SimStream): void {
    if (sim.dead) return
    sim.dead = true
    try {
      sim.down?.error({ streamErrorCode: 0x12 })
    } catch {
      /* closed */
    }
  }

  /** The server's queue for this viewer overflowed: reset the GOP and ask for a keyframe. */
  resetGop(): void {
    const live = this.streams.filter((s) => !s.dead && s.down)
    const cur = live.at(-1)
    if (cur) this.kill(cur)
    this.state.gopResets++
    this.encoder?.requestKeyframe()
  }

  // ─── viewer side ────────────────────────────────────────────────────────

  private watchRendering(): void {
    let last = 0
    const timer = setInterval(() => {
      const d = this.manager?.debug()[SENDER]
      if (!d) return
      const now = performance.now()
      for (let i = last; i < d.framesRendered; i++) this.state.renderTimes.push(now)
      last = d.framesRendered
      if (this.state.renderTimes.length > 300) this.state.renderTimes.splice(0, this.state.renderTimes.length - 300)
    }, 10)
    this.stops.push(() => clearInterval(timer))
  }

  inject(kind: Injection): { rejected: boolean; reachedDecode: boolean } | null {
    const m = this.manager
    if (!m) return null
    const key = this.lastKey
    const delta = this.lastDelta
    let bytes: Uint8Array
    let opts: { key?: boolean; live?: boolean } = { key: true }
    switch (kind) {
      case 'random':
        bytes = crypto.getRandomValues(new Uint8Array(300))
        break
      case 'empty':
        bytes = new Uint8Array(0)
        break
      case 'profile1':
        bytes = new Uint8Array(key!)
        bytes[0] = bytes[0]! | 0x20 // profile_low_bit
        break
      case 'wrong-size': {
        bytes = new Uint8Array(key!)
        // frame_width_minus_1 starts at bit 36 (marker, profile, flags: 8; sync: 24; color: 4).
        const bit = 36 + 12
        bytes[bit >> 3] = bytes[bit >> 3]! ^ (0x80 >> (bit & 7))
        break
      }
      case 'truncated':
        bytes = key!.slice(0, 6)
        break
      case 'delta-as-key':
        bytes = new Uint8Array(delta!)
        break
      case 'key-without-k':
        bytes = new Uint8Array(key!)
        opts = { key: false, live: true }
        break
      case 'valid-key':
        bytes = new Uint8Array(key!)
        break
    }
    const before = m.debug()[SENDER]?.injectedDecoded ?? 0
    const r = m.inject(SENDER, bytes, opts)
    if (!r) return null
    return { rejected: r.rejected, reachedDecode: (m.debug()[SENDER]?.injectedDecoded ?? 0) > before }
  }

  sample(points: [number, number][]): number[][] | null {
    return this.manager?.samplePixels(SENDER, points) ?? null
  }

  snapshot(): LabState {
    this.state.encoder = this.encoder?.stats() ?? null
    this.state.viewer = this.manager?.debug()[SENDER] ?? null
    return this.state
  }

  error(msg: string): void {
    if (this.state.errors.length < 50) this.state.errors.push(msg)
  }
}

// ─── page wiring ──────────────────────────────────────────────────────────

const lab = new Lab()

declare global {
  interface Window {
    __videoLab?: {
      start(o?: Partial<LabOptions>): Promise<void>
      stop(): void
      set(o: Partial<LabOptions>): void
      state(): LabState
      resetGop(): void
      reshape(width: number, height: number): void
      inject(kind: Injection): { rejected: boolean; reachedDecode: boolean } | null
      sample(points: [number, number][]): number[][] | null
      quads: [number, number, number][]
    }
  }
}

window.__videoLab = {
  async start(o = {}) {
    writeOptions(o)
    await lab.start({
      ...readOptions(),
      ...(o.noise !== undefined ? { noise: o.noise } : {}),
      ...(o.reshape !== undefined ? { reshape: o.reshape } : {}),
    })
  },
  stop: () => lab.stop(),
  set(o) {
    writeOptions(o)
    lab.retune({ ...readOptions(), ...(o.noise !== undefined ? { noise: o.noise } : {}) })
  },
  state: () => lab.snapshot(),
  resetGop: () => lab.resetGop(),
  reshape: (w, h) => lab.reshape(w, h),
  inject: (k) => lab.inject(k),
  sample: (p) => lab.sample(p),
  quads: QUADS,
}

for (const id of ['width', 'height', 'fps', 'bitrate', 'bandwidth', 'latency', 'jitter', 'stall']) {
  const el = $<HTMLInputElement>(id)
  const out = document.getElementById(`${id}-v`)
  const show = () => {
    if (out) out.textContent = el.value
  }
  el.addEventListener('input', () => {
    show()
    if (['bandwidth', 'latency', 'jitter', 'stall'].includes(id)) lab.retune(readOptions())
  })
  show()
}

$('start').addEventListener('click', () => {
  lab.start(readOptions()).catch((e: unknown) => ($('error').textContent = String(e)))
})
$('stop').addEventListener('click', () => lab.stop())
$('reset').addEventListener('click', () => lab.resetGop())
$('inject').addEventListener('click', () => {
  const r = lab.inject('random')
  $('error').textContent = `injected random bytes: ${JSON.stringify(r)}`
})

setInterval(() => {
  const s = lab.snapshot()
  const e = s.encoder
  const v = s.viewer
  const now = performance.now()
  const fps = s.renderTimes.filter((t) => now - t < 1000).length
  const rows: [string, string | number][] = [
    ['capture', s.capture],
    ['share', `${s.shareId} ${s.width}x${s.height}`],
    ['source', e ? `${e.sourceWidth}x${e.sourceHeight}${e.letterboxed ? `, ${e.letterboxed} letterboxed` : ''}` : '-'],
    ['encode fps', e ? e.fps.toFixed(1) : '-'],
    ['bitrate kbps', e ? (e.bitrate / 1000).toFixed(0) : '-'],
    ['mode', `${s.mode} (${s.framerate} fps declared)`],
    ['target kbps / fps', e ? `${(e.targetBitrate / 1000).toFixed(0)} / ${e.targetFps}` : '-'],
    ['bytes / frame', e ? e.bytesPerFrame.toFixed(0) : '-'],
    ['send interval ms', e ? `${e.sendIntervalMs.toFixed(1)} ± ${e.sendJitterMs.toFixed(1)}` : '-'],
    ['arrival interval ms', v ? `${v.arrivalIntervalMs.toFixed(1)} ± ${v.arrivalJitterMs.toFixed(1)}` : '-'],
    ['render interval ms', v ? `${v.renderIntervalMs.toFixed(1)} ± ${v.renderJitterMs.toFixed(1)}` : '-'],
    ['playout delay ms', v?.paced ? `${v.playoutDelayMs.toFixed(0)} (late drops ${v.lateDrops})` : 'not paced'],
    ['dropped', e?.dropped ?? '-'],
    ['keyframes', e?.keyframes ?? '-'],
    ['GOPs / resets', `${s.gops} / ${s.gopResets}`],
    ['decoded / rendered', v ? `${v.framesDecoded} / ${v.framesRendered}` : '-'],
    ['render fps', fps],
    ['rejected', v?.rejected ?? '-'],
    ['injected decoded', v?.injectedDecoded ?? '-'],
  ]
  $('stats').replaceChildren(
    ...rows.flatMap(([k, val]) => {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = String(val)
      return [dt, dd]
    }),
  )
}, 500)
