// Switching the microphone and the speaker, asked of the web view itself.
// The web client's switching (web/src/engine/client.ts startMic, the audio
// graph's setOutputDevice) is covered by its own browser suite in Chromium;
// what differs in this app is the web view (WKWebView on macOS, WebKitGTK on
// Linux) and the app's media-capture delegate (src/trust_macos.rs), which
// every getUserMedia may go through. So this does what a device switch does
// underneath, many times: stop the microphone and open another one (by
// deviceId, round the list and back to the default, then several opened
// back-to-back without waiting, the last one kept), and it reports what the
// web view offers for the speaker: whether setSinkId exists at all, on
// AudioContext or only on <audio> (the client's fallback), how many
// speakers enumerateDevices lists, and what setSinkId answers outside a user
// gesture (WebKit refuses it there; the client retries on the next click).
//
// Two ways to run it:
//   - test mode (src/testmode.rs) with MUMBLE_NEO_DESKTOP_TEST_AUDIO=1 runs it
//     on a server's page after its load event (after the camera probe, if
//     that runs too) and reports the result through the page report
//     ("audio"); desktop-tauri/test/smoke.mjs checks it;
//   - by hand: open Web Inspector on a server's page in a debug build, paste
//     this file into the console, then run: await neoAudioProbe()
//
// Plain script, no imports: testmode.rs embeds it with include_str!.
window.neoAudioProbe = async function neoAudioProbe(opts) {
  const ROUNDS = (opts && opts.rounds) || 4
  const BURST = 4
  const err = (e) => ({ name: (e && e.name) || 'Error', message: String((e && e.message) || e) })
  const within = (p, ms, what) =>
    Promise.race([
      p,
      new Promise((_, reject) =>
        setTimeout(() => reject(Object.assign(new Error(`${what} did not settle within ${ms} ms`), { name: 'TimeoutError' })), ms),
      ),
    ])
  const md = navigator.mediaDevices
  const out = {
    api: {
      getUserMedia: !!(md && md.getUserMedia),
      enumerateDevices: !!(md && md.enumerateDevices),
      audioContextSetSinkId: typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype,
      mediaElementSetSinkId: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
      selectAudioOutput: !!(md && md.selectAudioOutput),
    },
  }
  if (!out.api.getUserMedia || !out.api.enumerateDevices) return out
  const list = async () =>
    (await md.enumerateDevices()).filter((d) => d.kind !== 'videoinput').map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label }))
  // Before any grant: labels (and, in WebKit, most devices) are hidden.
  try {
    const before = await list()
    out.before = { inputs: before.filter((d) => d.kind === 'audioinput').length, outputs: before.filter((d) => d.kind === 'audiooutput').length }
  } catch (e) {
    out.before = { error: err(e) }
  }
  const open = (id) =>
    within(md.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true, video: false }), 15_000, 'getUserMedia (a microphone permission prompt may be open)')
  const all = []
  const track = (s) => {
    const t = s.getAudioTracks()[0]
    if (t) all.push(t)
    return t
  }
  const describe = (t) => (t ? { label: t.label, state: t.readyState, muted: t.muted, deviceId: t.getSettings().deviceId || '' } : null)
  let current = null
  try {
    current = await open('')
    const first = track(current)
    out.first = describe(first)
  } catch (e) {
    out.first = { error: err(e) }
    return out
  }
  try {
    const after = await list()
    out.inputs = after.filter((d) => d.kind === 'audioinput')
    out.outputs = after.filter((d) => d.kind === 'audiooutput')
  } catch (e) {
    out.inputs = []
    out.outputs = []
    out.listError = err(e)
  }

  // Round and round: every input by its id, then the default; stop, then open.
  const ids = [...new Set(out.inputs.map((d) => d.id).filter((id) => id && id !== 'default'))]
  const ring = [...ids, '']
  const switches = []
  for (let r = 0; r < ROUNDS; r++) {
    for (const id of ring) {
      const was = current
      for (const t of was.getTracks()) t.stop()
      try {
        current = await open(id)
        const t = track(current)
        const ok = !!t && t.readyState === 'live' && (!id || t.getSettings().deviceId === undefined || t.getSettings().deviceId === id)
        switches.push(ok ? 1 : { id, got: describe(t) })
      } catch (e) {
        switches.push({ id, error: err(e) })
        current = null
        break
      }
    }
    if (!current) break
  }
  out.switches = { done: switches.length, ok: switches.filter((s) => s === 1).length, bad: switches.filter((s) => s !== 1).slice(0, 3) }

  // Back-to-back: several opened without waiting, the last one kept.
  if (current) {
    for (const t of current.getTracks()) t.stop()
    const order = Array.from({ length: BURST }, (_, i) => ring[i % ring.length])
    const settled = await Promise.allSettled(order.map((id) => open(id)))
    const streams = settled.map((s) => (s.status === 'fulfilled' ? s.value : null))
    streams.forEach((s) => s && track(s))
    const keep = streams[streams.length - 1]
    for (const s of streams) if (s && s !== keep) for (const t of s.getTracks()) t.stop()
    await new Promise((r) => setTimeout(r, 300))
    const kept = keep ? keep.getAudioTracks()[0] : null
    out.burst = {
      order: order.length,
      opened: streams.filter(Boolean).length,
      errors: settled.filter((s) => s.status === 'rejected').map((s) => err(s.reason)).slice(0, 3),
      kept: describe(kept),
    }
    current = keep
  }
  // Everything but the kept track has ended: nothing left holding a device.
  const keptTrack = current ? current.getAudioTracks()[0] : null
  out.leftLive = all.filter((t) => t !== keptTrack && t.readyState === 'live').length
  if (current) for (const t of current.getTracks()) t.stop()
  out.allEnded = all.every((t) => t.readyState === 'ended')

  // The speaker: what setSinkId answers here, outside a user gesture.
  const target = (out.outputs.find((d) => d.id && d.id !== 'default') || {}).id
  out.sink = { speakers: out.outputs.length }
  if (out.api.mediaElementSetSinkId) {
    const a = document.createElement('audio')
    for (const id of target ? [target, ''] : ['']) {
      try {
        await within(a.setSinkId(id), 5000, 'audio.setSinkId')
        out.sink[id ? 'element' : 'elementDefault'] = 'ok'
      } catch (e) {
        out.sink[id ? 'element' : 'elementDefault'] = err(e).name
      }
    }
  }
  if (out.api.audioContextSetSinkId && target) {
    const ctx = new AudioContext()
    try {
      await within(ctx.setSinkId(target), 5000, 'AudioContext.setSinkId')
      out.sink.context = 'ok'
    } catch (e) {
      out.sink.context = err(e).name
    } finally {
      await ctx.close()
    }
  }
  // Labels only (ids are long and say nothing here): the report rides on the title.
  const short = (ds) => ds.map((d) => (d.id ? d.label || '(no label)' : '(no id)'))
  out.inputs = short(out.inputs)
  out.outputs = short(out.outputs)
  return out
}
