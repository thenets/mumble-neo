// Wave 1 (agent 7: web audio/**) owns this file.
//
// Microphone and speaker devices (main thread only).

export interface MicrophoneOptions {
  /** '' or absent: the system default. */
  deviceId?: string
  /** Automatic gain control (default on). */
  autoGain?: boolean
  /** Echo cancellation (default on: everyone else is on speakers). */
  echoCancellation?: boolean
  /** Noise suppression (default on). */
  noiseSuppression?: boolean
}

export interface AudioDevices {
  inputs: MediaDeviceInfo[]
  outputs: MediaDeviceInfo[]
}

/** The capture constraints a voice app wants. */
export function microphoneConstraints(o: MicrophoneOptions = {}): MediaTrackConstraints {
  const base: MediaTrackConstraints = {
    echoCancellation: o.echoCancellation ?? true,
    noiseSuppression: o.noiseSuppression ?? true,
    // AGC pumps on music and quiet speech, but without it quiet speakers vanish.
    autoGainControl: o.autoGain ?? true,
    channelCount: 1,
  }
  // An empty deviceId means the default, which the constraint object expresses
  // by leaving it out: deviceId: '' is rejected.
  return o.deviceId ? { ...base, deviceId: { exact: o.deviceId } } : base
}

/** Open the microphone. Rejects with the browser's NotAllowedError/NotFoundError/... */
export async function openMicrophone(o: MicrophoneOptions = {}): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(o), video: false })
}

/** Switch AGC on the live track without reopening the device. */
export async function setAutoGain(stream: MediaStream, enabled: boolean): Promise<void> {
  const track = stream.getAudioTracks()[0]
  if (!track) return
  await track.applyConstraints({ ...track.getConstraints(), autoGainControl: enabled })
}

/** Stop every track (releases the device). */
export function closeMicrophone(stream: MediaStream | null): void {
  for (const t of stream?.getTracks() ?? []) t.stop()
}

/**
 * Inputs and outputs. Labels are empty until the page has had microphone
 * permission; outputs may be empty where the browser does not expose them
 * (Firefox without setSinkId, Safari).
 */
export async function listDevices(): Promise<AudioDevices> {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [] }
  const all = await navigator.mediaDevices.enumerateDevices()
  return {
    inputs: all.filter((d) => d.kind === 'audioinput'),
    outputs: all.filter((d) => d.kind === 'audiooutput'),
  }
}

/** Subscribe to device plug/unplug; returns the unsubscribe function. */
export function onDeviceChange(f: () => void): () => void {
  const md = navigator.mediaDevices
  if (!md) return () => {}
  md.addEventListener('devicechange', f)
  return () => md.removeEventListener('devicechange', f)
}

/** Whether audio output can be routed to a chosen device at all. */
export function canSelectOutput(): boolean {
  return (
    (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype) ||
    (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype)
  )
}
