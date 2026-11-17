// The postMessage protocol between engine/client.ts (main thread) and
// engine/serve.ts (the Worker, or the main thread with ?engine=main).
// Requests that answer carry an id; the reply echoes it.

import type { ClientCommand, CommandResult, ScreenShareUpdateCommand, ScreenShareWatchCommand } from '../contracts/commands'
import type { SessionId } from '../contracts/domain'
import type {
  BlobKind,
  BlobProgress,
  CaptureConfig,
  EngineEvents,
  GateConfig,
  IdentityInfo,
  LocalUserSettings,
  PlayoutSettings,
  PositionUpdate,
  CameraQuality,
  CameraWatchEntry,
  ShareMode,
  TransmitState,
} from '../contracts/engine'
import type { ResultCode } from '../contracts/commands'
import type { SessionConnectOptions } from '../net/session'
import type { ShareCapture, ShareSide } from './share'
import type { CameraCapture, CameraSide } from './camera'

export type ToWorker =
  | { t: 'connect'; o: SessionConnectOptions }
  | { t: 'disconnect' }
  | { t: 'retryNow' }
  | { t: 'wake' }
  | { t: 'unsupported'; missing: string[] }
  | { t: 'send'; id: number; cmd: ClientCommand }
  | { t: 'gate'; cfg: GateConfig }
  | { t: 'capture'; cfg: CaptureConfig }
  | { t: 'transmit'; s: TransmitState }
  | { t: 'local'; session: SessionId; v: LocalUserSettings }
  | { t: 'position'; p: PositionUpdate | null }
  | { t: 'playout'; p: PlayoutSettings }
  | { t: 'speakerPort'; session: SessionId; port: MessagePort }
  | { t: 'capturePort'; port: MessagePort }
  /** progress: post 'progress' replies for this id as the bytes move. */
  | { t: 'fetchBlob'; id: number; hash: Uint8Array; progress?: boolean }
  | { t: 'putBlob'; id: number; kind: BlobKind; bytes: Uint8Array; mime: string; targetId?: number; progress?: boolean }
  /** Cancel the fetchBlob / putBlob with this id (its reply is no longer awaited). */
  | { t: 'cancelBlob'; id: number }
  | { t: 'identity'; id: number }
  // Screen sharing. Transferred: c.video, c.audioPort, frame, canvas, port.
  | { t: 'startShare'; id: number; c: ShareCapture }
  /** One captured frame (the fallback path without MediaStreamTrackProcessor). */
  | { t: 'shareFrame'; frame: VideoFrame; gen: number }
  | { t: 'stopShare' }
  | { t: 'setShareAudio'; id: number; on: boolean }
  /** fps: the capture's frame rate after the main thread re-constrained it (0: unknown). */
  | { t: 'setShareMode'; id: number; mode: ShareMode; fps: number }
  | { t: 'watch'; id: number; session: SessionId }
  | { t: 'unwatch'; session: SessionId }
  | { t: 'shareCanvas'; session: SessionId; canvas: OffscreenCanvas }
  | { t: 'shareSpeakerPort'; session: SessionId; port: MessagePort }
  /** Debug hook: inject a frame on the receive path / read back drawn pixels. */
  | { t: 'shareInject'; id: number; session: SessionId; bytes: Uint8Array; key?: boolean; live?: boolean }
  | { t: 'shareSample'; id: number; session: SessionId; points: [number, number][] }
  // Camera video. Transferred: c.video, frame, canvas.
  | { t: 'startCamera'; id: number; c: CameraCapture }
  | { t: 'cameraFrame'; frame: VideoFrame; gen: number }
  /** error: why the main thread ended it (the track ended, the page hid), shown as the camera's error. */
  | { t: 'stopCamera'; error?: string }
  /** Another device while live (c replaces the capture). */
  | { t: 'cameraSource'; id: number; c: CameraCapture }
  /** capture: the track's settings after the main thread re-constrained it. */
  | { t: 'cameraQuality'; id: number; q: CameraQuality; capture?: { width: number; height: number; fps: number } }
  | { t: 'cameraWatch'; entries: CameraWatchEntry[] }
  | { t: 'cameraCanvas'; session: SessionId; canvas: OffscreenCanvas }
  | { t: 'cameraSample'; id: number; session: SessionId; points: [number, number][] }
  | { t: 'dispose' }

export interface ReplyValues {
  send: CommandResult
  fetchBlob: { bytes: Uint8Array; mime: string }
  putBlob: Uint8Array
  identity: IdentityInfo
  startShare: { ok: true } | { ok: false; error: string }
  setShareAudio: CommandResult<ScreenShareUpdateCommand>
  setShareMode: { ok: true } | { ok: false; error: string }
  watch: CommandResult<ScreenShareWatchCommand>
  shareInject: { rejected: boolean; reachedDecode: boolean } | null
  shareSample: number[][] | null
  startCamera: { ok: true } | { ok: false; error: string }
  cameraSource: { ok: true } | { ok: false; error: string }
  cameraQuality: { ok: true } | { ok: false; error: string }
  cameraSample: number[][] | null
}

export type RpcError = { code: ResultCode | 'error'; message: string }

export type FromWorker =
  | { [K in keyof EngineEvents]: { t: 'event'; k: K; e: EngineEvents[K] } }[keyof EngineEvents]
  | { t: 'reply'; id: number; ok: true; value: unknown }
  | { t: 'reply'; id: number; ok: false; error: RpcError }
  /** How far the fetchBlob / putBlob with this id has got. */
  | { t: 'progress'; id: number; p: BlobProgress }
  | ShareSide
  | CameraSide

/** The subset of MessagePort / Worker / DedicatedWorkerGlobalScope both ends use. */
export interface Endpoint {
  postMessage(m: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', f: (ev: MessageEvent) => void): void
}
