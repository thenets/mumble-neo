// Wire protocol types, mirroring gateway/internal/hub/messages.go.
//
// This file is the contract between the two halves. It is duplicated rather than
// generated because the gateway is Go and this is TypeScript, and a codegen step
// for eight message shapes is more machinery than it is worth.

export interface WireChannel {
  id: number
  parent: number
  name: string
  description?: string
  position: number
  temporary: boolean
  maxUsers?: number
  links?: number[]
  users: number
  canEnter: boolean
}

export interface WireUser {
  session: number
  name: string
  channel: number
  userId?: number
  comment?: string
  mute: boolean
  deaf: boolean
  selfMute: boolean
  selfDeaf: boolean
  suppress?: boolean
  recording?: boolean
  talking: boolean
  local?: boolean
}

/** A Mumble server the gateway offers, from GET /api/servers. */
export interface WireServer {
  id: string
  name: string
  address: string
  /**
   * Whether *this caller* must type the server password. True for a guest when
   * SSO is on and the server has one; false for a signed-in user, whose
   * password the gateway supplies. Absent on an older gateway or with SSO off,
   * which means "as before": the gateway handles configured servers itself.
   */
  passwordRequired?: boolean
}

export interface ServersResponse {
  servers: WireServer[]
  /** Whether the browser may type an address the gateway was not configured with. */
  allowAny: boolean
}

export interface WireStats {
  transport: string
  connected: boolean
  packetsSent: number
  packetsRecv: number
  candidatePair?: string
  mumbleRecv: number
  mumbleSent: number
  mumbleRttMs?: number
}

export interface ChatLine {
  id: number
  from: string
  fromSession: number
  text: string
  /** Channel, tree, or direct message target. */
  scope: 'channel' | 'tree' | 'direct' | 'system'
  targetId?: number
  at: number
}

export interface ServerMessage {
  type: string
  message?: string
  /**
   * Classifies an error the client must act on. 'session-replaced': the same
   * user (or, for a guest, the same name) joined again from another tab or
   * device and the server dropped this session. Do not reconnect: that would
   * just take the session back from the other tab.
   */
  code?: string
  self?: WireUser
  channels?: WireChannel[]
  users?: WireUser[]
  sdp?: string
  transport?: string
  /** welcome: TURN (and any other) servers this browser should gather through. */
  iceServers?: RTCIceServer[]
  roster?: { channels: WireChannel[]; users: WireUser[]; self: WireUser }
  serverAddress?: string
  serverName?: string
  from?: string
  fromSession?: number
  channelId?: number
  treeId?: number
  toSession?: number
  text?: string
  speaking?: number[]
  clientTime?: number
  serverTime?: number
  stats?: WireStats
}

export type ConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'need-mic'
  | 'negotiating'
  | 'connected'
  | 'reconnecting'
  | 'failed'

// Slots must match the gateway's -slots flag. The gateway is the authority, but
// the offer has to be built before the answer arrives, so the client commits to a
// count and the gateway is configured to match.
export const AUDIO_SLOTS = 4