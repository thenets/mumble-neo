/**
 * Measuring the audio a browser actually plays, per speaker.
 *
 * The app plays every remote speaker through its own AudioWorkletNode named
 * 'neo-playback', built with processorOptions { session, name } (see
 * web/src/audio/graph.ts). That node's output is the decoded, jitter-buffered,
 * concealed PCM -- the last thing before the speaker's gain and the speakers.
 *
 * So the tap wraps the page's AudioWorkletNode constructor before any app code
 * runs, and for every 'neo-playback' node it hangs an AnalyserNode off the
 * worklet output ("pre": what the engine decoded) and, by also wrapping
 * AudioNode.prototype.connect, a second one off the node it is connected to --
 * the per-speaker GainNode ("post": after local volume, local mute and priority
 * ducking). Nothing in web/src exports a test hook for this; the tap only
 * depends on the worklet's registered name and its processorOptions, which are
 * part of the documented contract.
 *
 * Attribution is by session and by frequency: a measurement names the speaker
 * both ways, and the two have to agree.
 *
 * MIC / MIC_LEVEL wrap getUserMedia to read the capture side: the constraints
 * asked for, and the live level of what the browser built out of the fixture
 * (after echo cancellation, noise suppression and AGC).
 */

/** initScript is injected with page.addInitScript, before any page script. */
export function initScript() {
  if (window.__neoTap) return
  const tap = { speakers: {}, nodes: [], ctx: null }
  window.__neoTap = tap

  const analyse = (ctx, from) => {
    const a = ctx.createAnalyser()
    a.fftSize = 4096
    a.smoothingTimeConstant = 0
    // Pulled through a zero gain to the destination: an analyser nothing pulls
    // from may never render, which would read as silence.
    const sink = ctx.createGain()
    sink.gain.value = 0
    origConnect.call(from, a)
    origConnect.call(a, sink)
    origConnect.call(sink, ctx.destination)
    return a
  }

  const origConnect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = origConnect.call(this, dest, ...rest)
    const rec = this.__neoSpeaker
    if (rec && dest instanceof AudioNode && !rec.post) {
      try {
        rec.post = analyse(this.context, dest)
        rec.postNode = dest
        dest.__neoPostTap = rec.post
      } catch {
        // a closed context; nothing to measure
      }
    }
    // The graph re-routes a speaker's gain with gain.disconnect() + connect()
    // (positional on/off), which drops the tap too: re-attach it on every
    // connect. Connecting an already connected pair is a no-op.
    if (this.__neoPostTap && dest !== this.__neoPostTap) {
      try {
        origConnect.call(this, this.__neoPostTap)
      } catch {
        // closed
      }
    }
    return out
  }

  const Original = window.AudioWorkletNode
  if (typeof Original !== 'function') return
  window.AudioWorkletNode = new Proxy(Original, {
    construct(target, args, newTarget) {
      const node = Reflect.construct(target, args, newTarget)
      const [ctx, name, options] = args
      if (name === 'neo-playback') {
        const po = options?.processorOptions ?? {}
        const rec = { session: po.session, name: po.name ?? '', share: Boolean(po.share), node, created: Date.now(), post: null }
        try {
          rec.preAnalyser = analyse(ctx, node)
        } catch {
          rec.preAnalyser = null
        }
        node.__neoSpeaker = rec
        // The latest node for a session wins. A sharer's screen audio has a
        // playback node of its own (processorOptions.share) under the same
        // session: it is kept apart, so it never stands in for their voice.
        if (rec.share) (tap.shares ??= {})[po.session] = rec
        else tap.speakers[po.session] = rec
        tap.nodes.push(rec)
        tap.ctx = ctx
      } else if (name === 'neo-capture') {
        tap.capture = { node, created: Date.now() }
        tap.ctx = ctx
      }
      return node
    },
  })

  const devices = navigator.mediaDevices
  if (devices && !devices.__neoWrapped) {
    const capture = devices.getUserMedia.bind(devices)
    devices.getUserMedia = async (constraints) => {
      const stream = await capture(constraints)
      window.__neoCapture = { constraints, stream }
      return stream
    }
    devices.__neoWrapped = true
  }
}

/**
 * MEASURE is evaluated in the page: a Goertzel magnitude at each requested
 * frequency, per speaker session, normalised by the strongest, plus the raw RMS
 * so "no audio" and "audio at the wrong frequency" are told apart.
 *
 * @param {{ freqs: number[], stage?: 'pre'|'post' }} arg
 */
export const MEASURE = ({ freqs, stage = 'post' }) => {
  const tap = window.__neoTap
  const recs = Object.values(tap?.speakers ?? {})
  if (recs.length === 0) return { error: 'no speakers', state: tap?.ctx?.state ?? 'none' }

  const slots = []
  for (const rec of recs) {
    const analyser = stage === 'pre' ? rec.preAnalyser : (rec.post ?? rec.preAnalyser)
    if (!analyser) continue
    const buf = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(buf)
    const rate = analyser.context.sampleRate
    const magnitudes = {}
    for (const f of freqs) magnitudes[f] = goertzel(buf, rate, f)
    const peak = Math.max(...Object.values(magnitudes), 1e-12)
    let energy = 0
    for (const v of buf) energy += v * v
    slots.push({
      slot: rec.session,
      session: rec.session,
      name: rec.name,
      magnitudes,
      relative: Object.fromEntries(Object.entries(magnitudes).map(([f, m]) => [f, m / peak])),
      rms: Math.sqrt(energy / buf.length),
    })
  }
  return { slots, state: tap.ctx?.state ?? 'none' }

  function goertzel(samples, sampleRate, frequency) {
    const n = samples.length
    const k = Math.round((n * frequency) / sampleRate)
    const omega = (2 * Math.PI * k) / n
    const coeff = 2 * Math.cos(omega)
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < n; i++) {
      const s0 = samples[i] + coeff * s1 - s2
      s2 = s1
      s1 = s0
    }
    return Math.sqrt(s1 * s1 + s2 * s2 - coeff * s1 * s2) / n
  }
}

/** SPEAKERS lists the playback nodes the app built: session, name, whether tapped post-gain. */
export const SPEAKERS = () =>
  Object.values(window.__neoTap?.speakers ?? {}).map((r) => ({
    session: r.session,
    name: r.name,
    post: Boolean(r.post),
    sampleRate: r.node.context.sampleRate,
    contextState: r.node.context.state,
  }))

/** MIC is evaluated in the page to read the capture side. */
export const MIC = () => {
  const capture = window.__neoCapture
  if (!capture) return { error: 'no getUserMedia yet' }
  return {
    constraints: capture.constraints,
    tracks: capture.stream.getAudioTracks().map((t) => ({
      label: t.label,
      enabled: t.enabled,
      readyState: t.readyState,
      settings: t.getSettings(),
    })),
  }
}

/**
 * MIC_LEVEL is evaluated in the page: the live input level in dBFS, from an
 * analyser on the captured stream (what the app's gate compares against), and
 * whether the app's gate is open right now (from window.__mumbleNeo).
 */
export const MIC_LEVEL = () => {
  const capture = window.__neoCapture
  if (!capture) return { error: 'no getUserMedia yet' }
  if (!window.__neoMic || window.__neoMic.stream !== capture.stream) {
    const ac = new AudioContext({ sampleRate: 48000 })
    const source = ac.createMediaStreamSource(capture.stream)
    const analyser = ac.createAnalyser()
    analyser.fftSize = 2048
    analyser.smoothingTimeConstant = 0
    const sink = ac.createGain()
    sink.gain.value = 0
    source.connect(analyser)
    analyser.connect(sink)
    sink.connect(ac.destination)
    window.__neoMic = { ac, analyser, buffer: new Float32Array(analyser.fftSize), stream: capture.stream }
  }
  const { ac, analyser, buffer } = window.__neoMic
  if (ac.state === 'suspended') ac.resume().catch(() => undefined)
  analyser.getFloatTimeDomainData(buffer)
  let energy = 0
  for (const v of buffer) energy += v * v
  const rms = Math.sqrt(energy / buffer.length)
  const hook = window.__mumbleNeo
  return {
    rms,
    db: rms > 0 ? 20 * Math.log10(rms) : -120,
    state: ac.state,
    gateOpen: hook?.stats?.gateOpen ?? null,
    appDb: hook?.stats?.inputDb ?? null,
    trackEnabled: capture.stream.getAudioTracks()[0]?.enabled ?? null,
  }
}
