// Microphone and speaker devices (main thread only).

import type { CaptureConfig, DeviceSettings } from '../contracts/engine'
import { micProblem } from './micModel'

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
  /** Video inputs (the camera picker). */
  cameras: MediaDeviceInfo[]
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

/**
 * What the browser does to the mic itself, given who else is processing it.
 * Automatic audio does its own gain and noise removal, and the browser's AGC
 * and noise suppression would fight it, so both are off; echo cancellation
 * stays on. Where the engine's noise remover could not load (`engineDenoise`
 * false: RNNoise, or for DeepFilterNet neither it nor RNNoise standing in),
 * the browser's suppression stands in. Manually, each is the user's setting.
 */
export function microphoneOptions(
  d: Pick<DeviceSettings, 'inputDeviceId' | 'autoGain' | 'echoCancellation'>,
  c: Pick<CaptureConfig, 'auto' | 'denoise'>,
  engineDenoise: boolean,
): MicrophoneOptions {
  const inEngine = c.denoise === 'rnnoise' || c.denoise === 'deepfilter'
  const o: MicrophoneOptions = c.auto
    ? { autoGain: false, noiseSuppression: !engineDenoise, echoCancellation: true }
    : {
        autoGain: d.autoGain,
        noiseSuppression: c.denoise === 'browser' || (inEngine && !engineDenoise),
        echoCancellation: d.echoCancellation ?? true,
      }
  if (d.inputDeviceId) o.deviceId = d.inputDeviceId
  return o
}

/**
 * Open the microphone. Rejects with the browser's NotAllowedError/NotFoundError/...
 * A chosen device that is not found opens the default instead: it may be
 * unplugged, and Safari and Brave give every device a new id each session,
 * so a choice saved earlier stops matching the very same microphone.
 */
export async function openMicrophone(o: MicrophoneOptions = {}): Promise<MediaStream> {
  const open = (o: MicrophoneOptions) => navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(o), video: false })
  try {
    return await open(o)
  } catch (e) {
    if (!o.deviceId || micProblem(e) !== 'no-device') throw e
    const { deviceId: _, ...rest } = o
    return open(rest)
  }
}

/** Switch AGC, noise suppression and echo cancellation on the live track without reopening the device. */
export async function applyMicrophoneOptions(stream: MediaStream, o: MicrophoneOptions): Promise<void> {
  const track = stream.getAudioTracks()[0]
  if (!track) return
  const c = microphoneConstraints(o)
  await track.applyConstraints({
    ...track.getConstraints(),
    autoGainControl: c.autoGainControl!,
    noiseSuppression: c.noiseSuppression!,
    echoCancellation: c.echoCancellation!,
  })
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
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [], cameras: [] }
  const all = await navigator.mediaDevices.enumerateDevices()
  return {
    inputs: all.filter((d) => d.kind === 'audioinput'),
    outputs: all.filter((d) => d.kind === 'audiooutput'),
    cameras: all.filter((d) => d.kind === 'videoinput'),
  }
}

/** Subscribe to device plug/unplug; returns the unsubscribe function. */
export function onDeviceChange(f: () => void): () => void {
  const md = navigator.mediaDevices
  if (!md) return () => {}
  md.addEventListener('devicechange', f)
  return () => md.removeEventListener('devicechange', f)
}

/** One entry of a device picker: '' is the system default. */
export interface DeviceChoice {
  value: string
  label: string
}

/**
 * What a device picker offers (Settings' Select, the footer's device menus):
 * "Default" first, then each device of the kind. The browser's own "default"
 * alias is left out (Default covers it). Labels are empty until the page has
 * had microphone permission, so a device is "Microphone 2" / "Output 2" then.
 */
export function deviceChoices(
  devices: readonly Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label'>[],
  kind: 'audioinput' | 'audiooutput' | 'videoinput',
): DeviceChoice[] {
  const own = devices.filter((d) => d.kind === kind && d.deviceId !== 'default' && d.deviceId !== '')
  const noun = kind === 'audioinput' ? 'Microphone' : kind === 'videoinput' ? 'Camera' : 'Output'
  return [
    { value: '', label: 'Default' },
    ...own.map((d, i) => ({ value: d.deviceId, label: d.label || `${noun} ${i + 1}` })),
  ]
}

/** Whether audio output can be routed to a chosen device at all. */
export function canSelectOutput(): boolean {
  return (
    (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype) ||
    (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype)
  )
}
