// Worker side of the engine RPC: an EngineCore driven by ToWorker messages,
// its events and replies posted back as FromWorker. engine.worker.ts calls
// this on its global scope; ?engine=main calls it on a MessagePort.

import { BlobError } from '../net/blobs'
import type { BlobProgress, BlobTransferOptions } from '../contracts/engine'
import { EngineCore, type CoreDeps } from './core'
import type { Endpoint, FromWorker, RpcError, ToWorker } from './rpc'

function rpcError(e: unknown): RpcError {
  if (e instanceof BlobError) return { code: e.code, message: e.message }
  return { code: 'error', message: e instanceof Error ? e.message : String(e) }
}

export function serveEngine(ep: Endpoint, deps: CoreDeps = {}): EngineCore {
  const post = (m: FromWorker, transfer: Transferable[] = []) => ep.postMessage(m, transfer)
  const core = new EngineCore((k, e) => post({ t: 'event', k, e } as FromWorker), { side: (m) => post(m), ...deps })
  const answer = (id: number, p: Promise<unknown>, transfer?: (v: unknown) => Transferable[]) => {
    p.then(
      (value) => post({ t: 'reply', id, ok: true, value }, transfer ? transfer(value) : []),
      (e: unknown) => post({ t: 'reply', id, ok: false, error: rpcError(e) }),
    )
  }
  // Blob transfers that can be cancelled (cancelBlob), by request id.
  const transfers = new Map<number, AbortController>()
  const transfer = (id: number, progress?: boolean): BlobTransferOptions => {
    const ctl = new AbortController()
    transfers.set(id, ctl)
    return { signal: ctl.signal, ...(progress ? { onProgress: (p: BlobProgress) => post({ t: 'progress', id, p }) } : {}) }
  }
  ep.addEventListener('message', (ev: MessageEvent<ToWorker>) => {
    const m = ev.data
    switch (m.t) {
      case 'connect':
        return core.connect(m.o)
      case 'disconnect':
        return core.disconnect()
      case 'retryNow':
        return core.retryNow()
      case 'wake':
        return core.wake()
      case 'unsupported':
        return core.setUnsupported(m.missing)
      case 'send':
        return answer(m.id, core.send(m.cmd))
      case 'gate':
        return core.setGate(m.cfg)
      case 'capture':
        return core.setCapture(m.cfg)
      case 'transmit':
        return core.setTransmit(m.s)
      case 'local':
        return core.setLocal(m.session, m.v)
      case 'position':
        return core.setPosition(m.p)
      case 'playout':
        return core.setPlayout(m.p)
      case 'speakerPort':
        return core.attachSpeakerPort(m.session, m.port)
      case 'capturePort':
        return core.attachCapturePort(m.port)
      case 'fetchBlob':
        return answer(
          m.id,
          core.fetchBlob(m.hash, transfer(m.id, m.progress)).then((d) => ({ bytes: d.bytes.slice(), mime: d.mime })).finally(() => transfers.delete(m.id)),
          (v) => [(v as { bytes: Uint8Array }).bytes.buffer as ArrayBuffer],
        )
      case 'putBlob':
        return answer(m.id, core.putBlob(m.kind, m.bytes, m.mime, m.targetId, transfer(m.id, m.progress)).finally(() => transfers.delete(m.id)))
      case 'cancelBlob':
        transfers.get(m.id)?.abort()
        transfers.delete(m.id)
        return
      case 'identity':
        return answer(m.id, core.getIdentity())
      case 'startShare':
        return answer(m.id, core.startShare(m.c))
      case 'shareFrame':
        return core.pushShareFrame(m.frame, m.gen)
      case 'stopShare':
        return core.stopShare()
      case 'setShareAudio':
        return answer(m.id, core.setShareAudio(m.on))
      case 'setShareMode':
        return answer(m.id, core.setShareMode(m.mode, m.fps))
      case 'watch':
        return answer(m.id, core.watch(m.session))
      case 'unwatch':
        return core.unwatch(m.session)
      case 'shareCanvas':
        return core.attachShareCanvas(m.session, m.canvas)
      case 'shareSpeakerPort':
        return core.attachShareSpeakerPort(m.session, m.port)
      case 'shareInject':
        return answer(m.id, Promise.resolve(core.share.inject(m.session, m.bytes, { key: m.key ?? false, live: m.live ?? false })))
      case 'shareSample':
        return answer(m.id, Promise.resolve(core.share.samplePixels(m.session, m.points)))
      case 'startCamera':
        return answer(m.id, core.startCamera(m.c))
      case 'cameraFrame':
        return core.camera.pushFrame(m.frame, m.gen)
      case 'stopCamera':
        return core.camera.stop(true, m.error)
      case 'cameraSource':
        return answer(m.id, core.camera.replaceSource(m.c))
      case 'cameraQuality':
        return answer(m.id, core.camera.setQuality(m.q, m.capture))
      case 'cameraWatch':
        return core.camera.setWatch(m.entries)
      case 'cameraCanvas':
        return core.camera.attachCanvas(m.session, m.canvas)
      case 'cameraSample':
        return answer(m.id, Promise.resolve(core.camera.samplePixels(m.session, m.points)))
      case 'dispose':
        return core.dispose()
    }
  })
  return core
}
