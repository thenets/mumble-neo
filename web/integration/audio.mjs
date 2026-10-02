/**
 * Measuring the audio a browser actually received.
 *
 * The gateway-side tests assert bytes, which is the strongest claim available and
 * the one the Go suite leans on. They cannot, however, answer the question a user
 * actually has: *did the sound come out of the speakers?* That needs the browser's
 * own decoder and audio pipeline, and only a browser can provide it.
 *
 * So this taps the receive path from outside the application. There is a
 * deliberate choice here not to add an instrumentation hook to web/src: the tap
 * works by wrapping RTCPeerConnection before any application code runs, then
 * reaching the inbound RTCRtpReceiver tracks directly. That keeps the test honest
 * -- it measures the stream the browser's WebRTC stack produced, not a copy the
 * app handed over -- and it means the harness cannot drift into depending on
 * internals that are free to change.
 *
 * Two independent signals are collected, because either alone is weak:
 *
 *   1. Frequency analysis of the decoded audio, which is what proves the *right
 *      person's* voice arrived.
 *   2. RTCRtpReceiver.getStats(), which proves packets arrived at all and is
 *      independent of whether the machine has a working audio output device.
 *
 * The second matters more than it looks. A headless browser has no speaker, and an
 * audio graph that never renders would silently report silence for a perfectly
 * working path. Stats cannot be fooled that way.
 */

/**
 * initScript is injected before any page script.
 *
 * It records every peer connection the app creates, so the tap can find the
 * inbound tracks afterwards. A Proxy is used rather than a wrapper function
 * because a wrapper loses the constructor's statics and prototype, and
 * application code does use both.
 *
 * It also records the stream handed back by getUserMedia, which is the only way to
 * ask the two questions a capture-side test needs to ask without an instrumentation
 * hook in web/src: is the outgoing track enabled right now, and how loud is the
 * microphone the browser actually built out of the fixture. The latter matters
 * because the fixture's amplitude on disk is not the level the browser presents --
 * echo cancellation, noise suppression and automatic gain control all sit in
 * between, and they move it by tens of decibels.
 */
export function initScript() {
  window.__neoPeers = []
  window.__neoTap = { installed: true }

  const Original = window.RTCPeerConnection
  window.RTCPeerConnection = new Proxy(Original, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget)
      window.__neoPeers.push(pc)
      return pc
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
 * MIC is evaluated in the page to read the capture side.
 *
 * It reports the constraints the app asked for and whether the outgoing track is
 * enabled, which together distinguish the two ways a user can be silenced: the
 * browser is capturing nothing at all, or it is capturing and the application has
 * muted the track. They look identical in every packet counter, because a disabled
 * track still produces RTP.
 */
export const MIC = () => {
  const capture = window.__neoCapture
  if (!capture) return { error: 'no getUserMedia yet' }
  const tracks = capture.stream.getAudioTracks()
  return {
    constraints: capture.constraints,
    tracks: tracks.map((t) => ({
      label: t.label,
      enabled: t.enabled,
      readyState: t.readyState,
      settings: t.getSettings(),
    })),
  }
}

/**
 * MIC_LEVEL is evaluated in the page to measure the live input level in dBFS.
 *
 * The analyser hangs off the captured stream rather than off a file, so it sees what
 * the browser's capture chain produced: that is the level the application's own
 * voice-activity gate will compare against its threshold, and the level a real
 * microphone would be presenting.
 *
 * The analyser is connected to a zero gain and then to the destination, because an
 * analyser nothing pulls from may never be rendered and would read as silence --
 * a false negative that looks exactly like a broken microphone.
 */
export const MIC_LEVEL = () => {
  const capture = window.__neoCapture
  if (!capture) return { error: 'no getUserMedia yet' }
  if (!window.__neoMic) {
    const ac = new AudioContext({ sampleRate: 48000 })
    const source = ac.createMediaStreamSource(capture.stream)
    const analyser = ac.createAnalyser()
    analyser.fftSize = 2048
    // The gate smooths its own reading; a raw frame is jittery enough that the
    // median of a few dozen of them is a far better summary than any single one.
    analyser.smoothingTimeConstant = 0
    const sink = ac.createGain()
    sink.gain.value = 0
    source.connect(analyser)
    analyser.connect(sink)
    sink.connect(ac.destination)
    window.__neoMic = { ac, analyser, buffer: new Float32Array(analyser.fftSize) }
  }
  const { ac, analyser, buffer } = window.__neoMic
  if (ac.state === 'suspended') ac.resume().catch(() => undefined)
  analyser.getFloatTimeDomainData(buffer)
  let energy = 0
  for (const v of buffer) energy += v * v
  const rms = Math.sqrt(energy / buffer.length)
  return {
    rms,
    db: rms > 0 ? 20 * Math.log10(rms) : -120,
    state: ac.state,
    // A disabled track renders silence forever, which is worth telling apart from
    // a quiet room: one is the application's doing, the other is the user's.
    trackEnabled: capture.stream.getAudioTracks()[0]?.enabled ?? null,
  }
}

/**
 * ATTACH is evaluated in the page once a session is connected.
 *
 * It builds one AudioContext per inbound track and taps it with an AnalyserNode.
 * The analyser is connected to the destination so the graph is pulled: an analyser
 * that nothing reads from may never be rendered at all, which would look exactly
 * like a broken audio path.
 */
export const ATTACH = () => {
  const peers = window.__neoPeers ?? []
  const taps = []
  let ctx = null

  const context = () => {
    if (!ctx) {
      ctx = new AudioContext({ sampleRate: 48000 })
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => undefined)
    }
    return ctx
  }

  for (const pc of peers) {
    for (const receiver of pc.getReceivers()) {
      if (!receiver.track) continue
      const ac = context()
      const source = ac.createMediaStreamSource(new MediaStream([receiver.track]))
      const analyser = ac.createAnalyser()
      analyser.fftSize = 4096
      analyser.smoothingTimeConstant = 0
      source.connect(analyser)
      analyser.connect(ac.destination)
      taps.push({ receiver, analyser, source })
    }
  }

  window.__neoAudio = {
    taps,
    sampleRate: () => ctx?.sampleRate ?? 48000,
    contextState: () => ctx?.state ?? 'none',
  }
  return taps.length
}

/**
 * MEASURE is evaluated in the page to read a spectrum.
 *
 * It runs a Goertzel filter at each requested frequency rather than reading the
 * analyser's FFT bins. Two reasons: the frequencies are known exactly, so a
 * direct evaluation is exact where a bin would quantise; and the FFT's window
 * smears energy across neighbours, which matters when the peaks of two peers sit
 * close together.
 *
 * The result is the magnitude at each frequency, normalised by the strongest, so
 * the caller can ask "which of these is dominant" without knowing anything about
 * absolute levels -- which vary with automatic gain control.
 */
export const MEASURE = (frequencies) => {
  const taps = window.__neoAudio?.taps ?? []
  if (taps.length === 0) return { error: 'no taps', state: window.__neoAudio?.contextState?.() }

  const results = []
  for (let i = 0; i < taps.length; i++) {
    const { analyser } = taps[i]
    const buf = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(buf)

    const rate = analyser.context.sampleRate
    const magnitudes = {}
    for (const f of frequencies) {
      magnitudes[f] = goertzel(buf, rate, f)
    }
    const peak = Math.max(...Object.values(magnitudes), 1e-12)
    // Also report raw level, so "no audio at all" is distinguishable from "audio
    // at the wrong frequency". They are different bugs and the caller needs to tell
    // them apart.
    let energy = 0
    for (const v of buf) energy += v * v
    results.push({
      slot: i,
      magnitudes,
      relative: Object.fromEntries(
        Object.entries(magnitudes).map(([f, m]) => [f, m / peak]),
      ),
      rms: Math.sqrt(energy / buf.length),
    })
  }
  return { slots: results, state: window.__neoAudio.contextState() }

  function goertzel(samples, sampleRate, frequency) {
    const n = samples.length
    const k = Math.round((n * frequency) / sampleRate)
    const omega = (2 * Math.PI * k) / n
    const coeff = 2 * Math.cos(omega)
    let s0 = 0
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < n; i++) {
      s0 = samples[i] + coeff * s1 - s2
      s2 = s1
      s1 = s0
    }
    return Math.sqrt(s1 * s1 + s2 * s2 - coeff * s1 * s2) / n
  }
}

/** STATS is evaluated in the page to read the receive-side RTP counters. */
export const STATS = async () => {
  const out = []
  for (const pc of window.__neoPeers ?? []) {
    const stats = await pc.getStats()
    stats.forEach((report) => {
      if (report.type !== 'inbound-rtp' || report.kind !== 'audio') return
      out.push({
        ssrc: report.ssrc,
        packetsReceived: report.packetsReceived ?? 0,
        packetsLost: report.packetsLost ?? 0,
        jitter: report.jitter ?? 0,
        bytesReceived: report.bytesReceived ?? 0,
        // The reason the browser thinks it is rate limited, if it thinks so at all.
        // A gateway relaying five speakers down four slots produces exactly this,
        // and it is invisible in packet counts.
        qualityLimitationReason: report.qualityLimitationReason ?? '',
        framesDecoded: report.framesDecoded ?? 0,
      })
    })
  }
  return out
}

/** OUTBOUND is evaluated in the page to read the microphone-side counters. */
export const OUTBOUND = async () => {
  const out = []
  for (const pc of window.__neoPeers ?? []) {
    const stats = await pc.getStats()
    stats.forEach((report) => {
      if (report.type !== 'outbound-rtp' || report.kind !== 'audio') return
      out.push({
        packetsSent: report.packetsSent ?? 0,
        bytesSent: report.bytesSent ?? 0,
        framesEncoded: report.framesEncoded ?? 0,
        // What the encoder chose, which is worth recording: a silent capture with
        // a working encoder looks identical to a broken one in packet counts.
        qualityLimitationReason: report.qualityLimitationReason ?? '',
      })
    })
  }
  return out
}