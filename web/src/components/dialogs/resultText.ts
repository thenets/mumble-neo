// Human text for request failures (CommandError), used by the toasts.

import type { CommandError, ResultCode } from '../../contracts/commands'
import { permName } from './permissions'

const TEXT: Record<ResultCode, string> = {
  'permission-denied': 'Permission denied.',
  'admin-protected': 'That user is protected by an administrator.',
  'invalid-channel-name': 'That channel name is not allowed.',
  'text-too-long': 'The text is too long.',
  'temporary-channel': 'Not possible in a temporary channel.',
  'not-registered': 'That needs a registered account.',
  'invalid-username': 'That name is not allowed.',
  'channel-full': 'The channel is full.',
  'nesting-limit': 'Channels cannot be nested that deep.',
  'channel-count-limit': 'The server has too many channels.',
  'channel-listener-limit': 'Too many people are listening to that channel.',
  'user-listener-limit': 'You are listening to too many channels.',
  'rate-limited': 'Slow down: too many requests.',
  'not-found': 'It no longer exists.',
  'invalid-argument': 'The server refused the request as invalid.',
  'blob-too-large': 'The file is too large for this server.',
  conflict: 'That conflicts with the current state.',
  unimplemented: 'The server does not support this yet.',
  internal: 'The server hit an internal error.',
  'registration-limit': 'The server has reached its limit of registered accounts. Ask an administrator.',
  disconnected: 'Not connected.',
  timeout: 'The server did not answer in time.',
}

export interface ErrorContext {
  channelName?: (id: number) => string | undefined
  userName?: (session: number) => string | undefined
}

/** One sentence describing why a request failed. `what` is e.g. "Saving the ACL". */
export function describeError(err: CommandError, what?: string, ctx: ErrorContext = {}): string {
  let text = TEXT[err.code] ?? 'The request failed.'
  if (err.code === 'permission-denied' && err.permission) {
    const where = err.channel !== undefined ? ctx.channelName?.(err.channel) : undefined
    text = `Permission denied: you need “${permName(err.permission)}”${where ? ` in #${where}` : ''}.`
  } else if (err.code === 'admin-protected' && err.session !== undefined) {
    const who = ctx.userName?.(err.session)
    if (who) text = `${who} is protected by an administrator.`
  }
  // The server's own detail is useful unless it just repeats the code.
  const detail = err.message.trim()
  if (detail && !/^permission denied/i.test(detail) && detail.toLowerCase() !== err.code.replace(/-/g, ' ')) {
    text += ` (${detail})`
  }
  return what ? `${what} failed. ${text}` : text
}

/** Name lookups for describeError from the dialogs' server state. */
export function errorContext(s: {
  channels: ReadonlyMap<number, { name: string }>
  users: ReadonlyMap<number, { name: string }>
}): ErrorContext {
  return { channelName: (id) => s.channels.get(id)?.name, userName: (id) => s.users.get(id)?.name }
}
