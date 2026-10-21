// The net layer's public surface, for engine/. Everything here runs
// in the engine Worker; nothing touches the DOM.

export { NetSession, backoffDelay, commandErrorFromResult, PROTO_MAJOR, PROTO_MINOR } from './session'
export type {
  ClientMsgInit,
  LinkStats,
  RequestOutcome,
  SessionConnectOptions,
  SessionDeps,
  SessionEvents,
  SyncSnapshot,
} from './session'
export { BlobClient, BlobError, cacheStorageBlobCache, MAX_BLOB_STREAMS } from './blobs'
export type { BlobCache, BlobClientOptions, BlobData } from './blobs'
export { loadIdentity, indexedDbStore, memoryStore, authTranscript, fingerprintOf, verifySignature } from './identity'
export type { Identity, IdentityStore, StoredIdentity } from './identity'
export { fetchInfo, parseInfo, NetError, PROTOCOL_VERSION } from './info'
export type { ServerInfo } from './info'
export { openSession, STREAM_BLOB_GET, STREAM_BLOB_PUT } from './transport'
export { openRelay } from './relay'
export { dialServer, RELAY_DELAY_MS } from './dial'
export type { Transport, ByteStream, Dialer } from './transport'
export {
  contextName,
  encodeClientVoice,
  decodeServerVoice,
  seqAdd,
  seqBefore,
  seqCompare,
  seqDiff,
  MAX_VOICE_DATAGRAM,
  TARGET_LOOPBACK,
  TARGET_NORMAL,
} from './datagram'
export type { IncomingVoice, OutgoingVoice, Position, VoiceContextName } from './datagram'
