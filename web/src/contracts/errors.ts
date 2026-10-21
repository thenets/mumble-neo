// Connection-level errors: why a connection attempt failed or a session
// ended, mapped from Reject reasons and WebTransport close codes
// (docs/protocol.md section 7). Request-level failures are CommandError in
// commands.ts.

export type ErrorCode =
  /** The browser lacks WebTransport (or another hard requirement). */
  | 'unsupported'
  /** /api/v1/info or the QUIC handshake could not reach the server (UDP blocked, down). */
  | 'unreachable'
  /** The certificate is not trusted and no usable certHashes were published. */
  | 'cert-untrusted'
  /** The server speaks another protocol major version. */
  | 'protocol-mismatch'
  /** Malformed traffic, wrong stream order, oversize frame, handshake timeout. */
  | 'protocol-error'
  | 'wrong-password'
  | 'name-taken'
  | 'name-invalid'
  | 'server-full'
  | 'banned'
  /** Signature or key refused. */
  | 'identity-rejected'
  /** Account link code or admin bootstrap token unknown / expired. */
  | 'invalid-link-code'
  | 'kicked'
  /** The same identity connected elsewhere. */
  | 'session-replaced'
  /** The session ended for another reason (server shutdown, slow consumer, network). */
  | 'closed'
  | 'registered-only'
  | 'rate-limited'
  /** The server is scaffolding and cannot serve sessions yet. */
  | 'unimplemented'
  /** The server serves a newer web client than this page (ConnectOptions.uiBuild): reload. */
  | 'ui-outdated'

export interface ClientError {
  code: ErrorCode
  message: string
  /** May the engine reconnect automatically after this? */
  retriable: boolean
  /** Join form field to highlight. */
  field?: 'password' | 'name' | 'address' | 'linkCode'
  /** For banned: when the ban ends (ms since epoch), 0 = permanent. */
  banExpires?: number
  /** For ui-outdated: the server's ui build id. */
  uiBuild?: string
}

interface ErrorInfo {
  code: ErrorCode
  message: string
  retriable: boolean
  field?: ClientError['field']
}

/** RejectReason (neo.proto) by number. Close code = 100 + reason. */
const REJECT: Record<number, ErrorInfo> = {
  1: { code: 'protocol-mismatch', message: 'The server speaks a different protocol version.', retriable: false },
  2: { code: 'name-invalid', message: 'That name is not allowed on this server.', retriable: false, field: 'name' },
  3: { code: 'wrong-password', message: 'Wrong server password.', retriable: false, field: 'password' },
  4: { code: 'name-taken', message: 'That name is already in use.', retriable: false, field: 'name' },
  5: { code: 'server-full', message: 'The server is full.', retriable: true },
  6: { code: 'banned', message: 'You are banned from this server.', retriable: false },
  7: { code: 'identity-rejected', message: 'The server rejected this browser identity.', retriable: false },
  8: { code: 'protocol-error', message: 'The handshake timed out.', retriable: true },
  9: { code: 'rate-limited', message: 'Too many connection attempts; try again shortly.', retriable: true },
  10: { code: 'registered-only', message: 'Only registered users may join this server.', retriable: false },
  11: { code: 'invalid-link-code', message: 'That code is unknown or expired.', retriable: false, field: 'linkCode' },
}

/** RemoveReason (neo.proto) by number. Close code = 200 + reason. */
const REMOVE: Record<number, ErrorInfo> = {
  0: { code: 'closed', message: 'Disconnected.', retriable: true },
  1: { code: 'kicked', message: 'You were kicked.', retriable: false },
  2: { code: 'banned', message: 'You were banned.', retriable: false },
  3: { code: 'closed', message: 'The connection timed out.', retriable: true },
  4: { code: 'session-replaced', message: 'You connected from another tab or device.', retriable: false },
  5: { code: 'closed', message: 'The server is restarting.', retriable: true },
  6: { code: 'closed', message: 'The connection could not keep up.', retriable: true },
  7: { code: 'protocol-error', message: 'Protocol error.', retriable: true },
}

const BASE: Record<number, ErrorInfo> = {
  0: { code: 'closed', message: 'Disconnected.', retriable: true },
  1: { code: 'protocol-error', message: 'Protocol error.', retriable: true },
  2: { code: 'closed', message: 'Server error.', retriable: true },
  3: { code: 'protocol-error', message: 'A message was too large.', retriable: true },
  4: { code: 'unimplemented', message: 'This server cannot accept sessions yet.', retriable: false },
}

/** Close code bases (docs/protocol.md section 7). */
export const CLOSE_REJECT_BASE = 100
export const CLOSE_REMOVE_BASE = 200

function build(info: ErrorInfo | undefined, reason: string, fallback: ErrorInfo): ClientError {
  const i = info ?? fallback
  const out: ClientError = { code: i.code, message: reason || i.message, retriable: i.retriable }
  if (i.field) out.field = i.field
  return out
}

/** Error for a Reject message (reason = RejectReason number). */
export function errorFromReject(reason: number, message = '', banExpiresUnix = 0): ClientError {
  const e = build(REJECT[reason], message, { code: 'protocol-error', message: 'Rejected.', retriable: false })
  if (e.code === 'banned') e.banExpires = banExpiresUnix * 1000
  return e
}

/** Error for a WebTransport session close (closeCode, reason from WebTransport.closed). */
export function errorFromClose(closeCode: number, reason = ''): ClientError {
  if (closeCode > CLOSE_REJECT_BASE && closeCode < CLOSE_REMOVE_BASE) {
    return errorFromReject(closeCode - CLOSE_REJECT_BASE, reason)
  }
  if (closeCode >= CLOSE_REMOVE_BASE && closeCode < CLOSE_REMOVE_BASE + 100) {
    return build(REMOVE[closeCode - CLOSE_REMOVE_BASE], reason, BASE[0]!)
  }
  return build(BASE[closeCode], reason, BASE[0]!)
}

/** Whether the engine must stop retrying (the user has to act). */
export function isFatal(e: ClientError): boolean {
  return !e.retriable
}
