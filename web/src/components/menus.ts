// The context menus of the channel tree and the roster. Items are filtered
// by what the store knows of your permissions (open them with a builder,
// showContextMenu(e, () => userMenu(...)), so an open menu updates when a
// PermissionQuery answers); the server still has the last
// word and a denied request shows as an error toast (state/engine.ts run()).

import { Perm, ROOT_CHANNEL, type ChannelId, type SessionId } from '../contracts/domain'
import type { AppEngine } from '../engineFactory'
import { appStore, can, dispatch, permissionKnown, selfUser } from '../state/app'
import type { MenuItem } from '../state/contextMenu'
import { openDialog } from '../state/dialogs'
import { run } from '../state/engine'
import { setRecording } from '../state/recording'
import { cameraShownStore, cameraSupportStore, cameraViewStore, focusCamera, localCameraStore, setCameraShown, stopCamera } from '../state/camera'
import { settingsStore } from '../settings/store'
import { localShareStore, shareSupportStore, startWatching, stopSharing, stopWatching, watchBlocker } from '../state/share'
import { messageUser, setUi, uiStore } from '../state/ui'

const SEP: MenuItem = { separator: true }

/** Channels with a PermissionQuery in flight, and the permEpoch it was sent in. */
const pendingQueries = new Map<ChannelId, number>()

/**
 * Ask for a channel's permissions once, so the next menu (or dialog) is
 * accurate. Concurrent askers share one in-flight PermissionQuery. A reply
 * that crosses a PermissionInfo{flush} (or a resync) was evaluated under the
 * old ACL: it is dropped and the channel asked again.
 */
export function ensurePermissions(engine: AppEngine, channel: ChannelId): void {
  const s = appStore.get()
  if (permissionKnown(s, channel) || s.status.phase !== 'connected') return
  if (pendingQueries.get(channel) === s.permEpoch) return
  const epoch = s.permEpoch
  pendingQueries.set(channel, epoch)
  void engine.send({ type: 'permissionQuery', channel }).then((r) => {
    if (pendingQueries.get(channel) === epoch) pendingQueries.delete(channel)
    if (appStore.get().permEpoch !== epoch) {
      ensurePermissions(engine, channel)
      return
    }
    if (r.ok) dispatch({ type: 'permission', channel: r.value.channel, permissions: r.value.permissions })
  })
}

/**
 * After a flush: re-ask what the UI always needs, root (the root-only bits:
 * Kick, Ban, Register, ...) and your own channel. Open menus and dialogs ask
 * for their own channel when they rebuild.
 */
export function refreshPermissions(engine: AppEngine): void {
  ensurePermissions(engine, ROOT_CHANNEL)
  const me = selfUser(appStore.get())
  if (me) ensurePermissions(engine, me.channel)
}

export function joinChannel(engine: AppEngine, channel: ChannelId): void {
  const s = appStore.get()
  const me = selfUser(s)
  if (!me || me.channel === channel) return
  void run(engine, { type: 'userState', channel })
}

export function channelMenu(engine: AppEngine, channel: ChannelId): MenuItem[] {
  ensurePermissions(engine, ROOT_CHANNEL)
  ensurePermissions(engine, channel)
  const s = appStore.get()
  const ch = s.channels.get(channel)
  const me = selfUser(s)
  if (!ch || !me) return []
  const listening = me.listening.includes(channel)
  const isRoot = ch.parent === null
  const write = can(s, channel, Perm.Write)
  return [
    {
      label: me.channel === channel ? 'You are here' : 'Join channel',
      disabled: me.channel === channel || !ch.canEnter,
      onSelect: () => joinChannel(engine, channel),
    },
    {
      label: listening ? 'Stop listening' : 'Listen to channel',
      disabled: !listening && (me.channel === channel || !can(s, channel, Perm.Listen)),
      onSelect: () =>
        void run(engine, { type: 'userState', ...(listening ? { listeningRemove: [channel] } : { listeningAdd: [channel] }) }),
    },
    SEP,
    {
      label: 'Create subchannel…',
      disabled: !can(s, channel, Perm.MakeChannel) && !can(s, channel, Perm.MakeTempChannel),
      onSelect: () => openDialog({ kind: 'channelEdit', parent: channel }),
    },
    { label: 'Edit channel…', disabled: !write, onSelect: () => openDialog({ kind: 'channelEdit', channelId: channel }) },
    {
      label: 'Link channels…',
      disabled: !can(s, channel, Perm.LinkChannel),
      onSelect: () => openDialog({ kind: 'channelLink', channelId: channel }),
    },
    { label: 'Access control…', disabled: !write, onSelect: () => openDialog({ kind: 'acl', channelId: channel }) },
    ...(isRoot
      ? [SEP, ...serverItems(engine)]
      : [
          SEP,
          {
            label: 'Remove channel',
            danger: true,
            disabled: !write,
            onSelect: () => void run(engine, { type: 'channelRemove', channel }),
          },
        ]),
  ]
}

/**
 * The server's own dialogs, as far as your permissions go: Server info,
 * Registered users (Register), Ban list (Ban). The root channel's context
 * menu and the command bar's Server menu both list them.
 */
export function serverItems(engine: AppEngine): MenuItem[] {
  ensurePermissions(engine, ROOT_CHANNEL)
  const s = appStore.get()
  return [
    { label: 'Server info…', onSelect: () => openDialog({ kind: 'serverInfo' }) },
    ...(can(s, ROOT_CHANNEL, Perm.Register) ? [{ label: 'Registered users…', onSelect: () => openDialog({ kind: 'registeredUsers' }) }] : []),
    ...(can(s, ROOT_CHANNEL, Perm.Ban) ? [{ label: 'Ban list…', onSelect: () => openDialog({ kind: 'banList' }) }] : []),
  ]
}

/** Watch / stop watching another user's screen, and its audio volume; only for a share you can watch. */
function shareItems(engine: AppEngine, session: SessionId, anchor: { x: number; y: number }): MenuItem[] {
  const s = appStore.get()
  const share = s.users.get(session)?.screenShare
  if (!share) return []
  const watching = uiStore.get().viewing === session
  if (!watching && watchBlocker(s, session, shareSupportStore.get())) return []
  return [
    watching
      ? { label: 'Stop watching', onSelect: () => stopWatching(engine) }
      : { label: 'Watch screen', onSelect: () => startWatching(engine, session) },
    ...(share.audioChannels > 0
      ? [{ label: 'Screen audio volume…', onSelect: () => setUi({ volume: { session, x: anchor.x, y: anchor.y, share: true } }) }]
      : []),
  ]
}

/** Enlarge, or show / hide (when cameras do not show by themselves), another user's camera in your channel. */
function cameraItems(session: SessionId): MenuItem[] {
  const s = appStore.get()
  const u = s.users.get(session)
  const me = selfUser(s)
  if (!u?.camera || !me || u.channel !== me.channel || cameraSupportStore.get()?.decode === false) return []
  if (!settingsStore.get().cameraAutoShow) {
    const shown = cameraShownStore.get().has(session)
    return [{ label: shown ? 'Hide camera' : 'Show camera', onSelect: () => setCameraShown(session, !shown) }]
  }
  const focused = cameraViewStore.get().focus === session
  return [{ label: focused ? 'Back to the camera grid' : 'Enlarge camera', onSelect: () => focusCamera(focused ? null : session) }]
}

export function userMenu(engine: AppEngine, session: SessionId, anchor: { x: number; y: number }): MenuItem[] {
  const s = appStore.get()
  const u = s.users.get(session)
  const me = selfUser(s)
  if (!u || !me) return []
  ensurePermissions(engine, ROOT_CHANNEL)
  ensurePermissions(engine, u.channel)
  const isSelf = session === me.session
  const muteDeafen = can(s, u.channel, Perm.MuteDeafen)
  const resetContent = can(s, ROOT_CHANNEL, Perm.ResetUserContent)
  // Mumble's rule: suppressing (and lifting it) needs MuteDeafen in the user's channel.
  const suppressItem: MenuItem = {
    label: u.suppress ? 'Unsuppress' : 'Suppress',
    disabled: !muteDeafen,
    onSelect: () => void run(engine, { type: 'userState', ...(isSelf ? {} : { session }), suppress: !u.suppress }),
  }

  if (isSelf) {
    return [
      { label: 'Edit comment…', onSelect: () => openDialog({ kind: 'comment' }) },
      { label: 'Change avatar…', onSelect: () => openDialog({ kind: 'avatar' }) },
      {
        label: u.userId === undefined ? 'Register' : 'Registered',
        disabled: u.userId !== undefined || !(can(s, ROOT_CHANNEL, Perm.SelfRegister) || can(s, ROOT_CHANNEL, Perm.Register)),
        onSelect: () => void run(engine, { type: 'register' }),
      },
      { label: 'Identity and linked browsers…', onSelect: () => openDialog({ kind: 'identity' }) },
      ...(s.config?.allowRecording || u.recording
        ? [{ label: u.recording ? 'Stop recording' : 'Start recording', onSelect: () => void setRecording(engine, !u.recording) }]
        : []),
      ...(localShareStore.get().phase !== 'idle' ? [{ label: 'Stop sharing screen', onSelect: () => stopSharing(engine) }] : []),
      ...(localCameraStore.get().phase !== 'idle' ? [{ label: 'Turn camera off', onSelect: () => stopCamera(engine) }] : []),
      SEP,
      {
        label: u.prioritySpeaker ? 'Clear priority speaker' : 'Priority speaker',
        disabled: !muteDeafen,
        onSelect: () => void run(engine, { type: 'userState', prioritySpeaker: !u.prioritySpeaker }),
      },
      // Only offered when it applies: you cannot suppress yourself in Mumble either.
      ...(u.suppress ? [suppressItem] : []),
      { label: 'Information…', onSelect: () => openDialog({ kind: 'userInfo', session }) },
    ]
  }

  return [
    { label: 'Send direct message', disabled: !can(s, u.channel, Perm.TextMessage), onSelect: () => messageUser(session) },
    { label: 'Local volume…', onSelect: () => setUi({ volume: { session, x: anchor.x, y: anchor.y } }) },
    ...shareItems(engine, session, anchor),
    ...cameraItems(session),
    SEP,
    {
      label: u.mute ? 'Unmute' : 'Mute',
      disabled: !muteDeafen,
      onSelect: () => void run(engine, { type: 'userState', session, mute: !u.mute }),
    },
    {
      label: u.deaf ? 'Undeafen' : 'Deafen',
      disabled: !muteDeafen,
      onSelect: () => void run(engine, { type: 'userState', session, deaf: !u.deaf }),
    },
    suppressItem,
    {
      label: u.prioritySpeaker ? 'Clear priority speaker' : 'Priority speaker',
      disabled: !muteDeafen,
      onSelect: () => void run(engine, { type: 'userState', session, prioritySpeaker: !u.prioritySpeaker }),
    },
    SEP,
    {
      label: 'Register',
      disabled: u.userId !== undefined || !can(s, ROOT_CHANNEL, Perm.Register),
      onSelect: () => void run(engine, { type: 'register', session }),
    },
    { label: 'Information…', onSelect: () => openDialog({ kind: 'userInfo', session }) },
    ...(u.comment || u.commentHash ? [{ label: 'View comment…', onSelect: () => openDialog({ kind: 'comment', session }) }] : []),
    ...(resetContent
      ? [
          {
            label: 'Reset comment',
            disabled: !u.comment && !u.commentHash,
            onSelect: () => void run(engine, { type: 'userState', session, comment: '' }),
          },
          {
            label: 'Reset avatar',
            disabled: !u.avatarHash,
            onSelect: () => void run(engine, { type: 'userState', session, resetAvatar: true }),
          },
        ]
      : []),
    SEP,
    {
      label: 'Kick…',
      danger: true,
      disabled: !can(s, ROOT_CHANNEL, Perm.Kick),
      onSelect: () => openDialog({ kind: 'kickBan', session, ban: false }),
    },
    {
      label: 'Ban…',
      danger: true,
      disabled: !can(s, ROOT_CHANNEL, Perm.Ban),
      onSelect: () => openDialog({ kind: 'kickBan', session, ban: true }),
    },
  ]
}
