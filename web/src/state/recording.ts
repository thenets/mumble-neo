// Your recording flag (UserStateChange.recording, offered only when the
// server's ServerConfig.allow_recording says so) and, where the engine hands
// out the mixed output (engine.recordOutput) and the browser has
// MediaRecorder, a local recording of what you hear, saved as a download
// when it stops. The flag is what everyone else sees; the file never leaves
// this browser.
//
// The flag is re-sent after a reconnect while you still want it (bind.ts
// calls restoreRecording on every sync), and a disconnect stops the local
// recording and saves what it has.

import { toast } from '../components/Toast'
import type { AppEngine } from '../engineFactory'
import { run } from './engine'
import { createStore, useStore } from './store'

interface LocalRecording {
  recorder: MediaRecorder
  chunks: Blob[]
  startedAt: number
}

let local: LocalRecording | null = null
let wanted = false

/** True while a local file is being recorded (the voice bar shows it in the tooltip). */
export const localRecordingStore = createStore(false)

export function useLocalRecording(): boolean {
  return useStore(localRecordingStore, (s) => s)
}

/** Turn your recording flag on or off; on also starts the local file when the engine can give one. */
export async function setRecording(engine: AppEngine, on: boolean): Promise<void> {
  wanted = on
  const r = await run(engine, { type: 'userState', recording: on }, on ? 'Starting to record' : 'Stopping the recording')
  if (on) {
    if (r.ok && wanted) startLocal(engine)
    else if (!r.ok) wanted = false
  } else {
    stopLocal(engine)
  }
}

/** After a (re)sync: the server starts every session with recording off, so say it again. */
export function restoreRecording(engine: AppEngine): void {
  if (!wanted) return
  void engine.send({ type: 'userState', recording: true }).then((r) => {
    if (!r.ok && r.error.code !== 'disconnected') {
      toast('Could not restore your recording flag after reconnecting.', { kind: 'error' })
    }
  })
}

/** Back on the join screen: stop wanting the flag and save the file. */
export function endRecording(engine: AppEngine): void {
  wanted = false
  stopLocal(engine)
}

function startLocal(engine: AppEngine): void {
  if (local || typeof MediaRecorder === 'undefined') return
  const stream = engine.recordOutput?.()
  if (!stream) return
  let recorder: MediaRecorder
  try {
    recorder = new MediaRecorder(stream)
  } catch (e) {
    console.warn('mumble-neo: cannot record the output', e)
    engine.stopRecordOutput?.()
    return
  }
  const rec: LocalRecording = { recorder, chunks: [], startedAt: Date.now() }
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) rec.chunks.push(e.data)
  }
  recorder.onstop = () => save(rec)
  recorder.start(1000)
  local = rec
  localRecordingStore.set(true)
}

function stopLocal(engine: AppEngine): void {
  const rec = local
  if (!rec) return
  local = null
  localRecordingStore.set(false)
  if (rec.recorder.state !== 'inactive') rec.recorder.stop()
  engine.stopRecordOutput?.()
}

function save(rec: LocalRecording): void {
  if (rec.chunks.length === 0) return
  const type = rec.recorder.mimeType || 'audio/webm'
  const blob = new Blob(rec.chunks, { type })
  const ext = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : 'webm'
  const stamp = new Date(rec.startedAt).toISOString().slice(0, 19).replace(/[T:]/g, '-')
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `mumble-neo-${stamp}.${ext}`
  a.hidden = true
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  toast(`Recording saved as ${a.download}.`, { kind: 'success' })
}
