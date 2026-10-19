// The engine Worker entry point: the WebTransport session, identity, Opus
// encode/decode, jitter buffers, talking detection and stats all live here
// (engine/core.ts). The main thread talks to it through engine/client.ts.

/// <reference lib="webworker" />

import { serveEngine } from './serve'

declare const self: DedicatedWorkerGlobalScope

serveEngine(self)
