// Renders the dialog requested with openDialog() (state/dialogs.ts). Mount
// once inside <EngineContext.Provider>, next to <ToastHost /> and
// <ContextMenu />.
//
// Voice targets and their key bindings are owned by the caller (the UI core
// persists them and re-sends the targets after each reconnect), so they come
// in as props. fetchInfo overrides how ServerInfo loads /api/v1/info.

import type { InfoResponse } from '../contracts/api'
import { closeDialog, useDialog } from '../state/dialogs'
import { AclEditorDialog } from './dialogs/AclEditorDialog'
import { AvatarUploaderDialog } from './dialogs/AvatarUploaderDialog'
import { BanListDialog } from './dialogs/BanListDialog'
import { ChannelEditDialog } from './dialogs/ChannelEditDialog'
import { ChannelLinkDialog } from './dialogs/ChannelLinkDialog'
import { CommentEditorDialog } from './dialogs/CommentEditorDialog'
import { IdentityDialog } from './dialogs/IdentityDialog'
import { KickBanDialog } from './dialogs/KickBanDialog'
import { RegisteredUsersDialog } from './dialogs/RegisteredUsersDialog'
import { ServerInfoDialog } from './dialogs/ServerInfoDialog'
import { UserInfoDialog } from './dialogs/UserInfoDialog'
import { VoiceTargetsEditorDialog } from './dialogs/VoiceTargetsEditorDialog'
import type { VoiceTargetBindings, VoiceTargetConfig } from './dialogs/voiceTargets'

export interface DialogHostProps {
  voiceTargets: VoiceTargetConfig[]
  onVoiceTargetsChange: (t: VoiceTargetConfig[]) => void
  bindings: VoiceTargetBindings
  onBindingsChange: (b: VoiceTargetBindings) => void
  fetchInfo?: () => Promise<InfoResponse>
}

export function DialogHost(props: DialogHostProps) {
  const d = useDialog()
  if (!d) return null
  const onClose = closeDialog
  // Keyed by the request so switching dialogs (or targets) remounts cleanly.
  const key = JSON.stringify(d)
  switch (d.kind) {
    case 'channelEdit':
      return <ChannelEditDialog key={key} channelId={d.channelId} parent={d.parent} onClose={onClose} />
    case 'channelLink':
      return <ChannelLinkDialog key={key} channelId={d.channelId} onClose={onClose} />
    case 'acl':
      return <AclEditorDialog key={key} channelId={d.channelId} onClose={onClose} />
    case 'kickBan':
      return <KickBanDialog key={key} session={d.session} ban={d.ban} onClose={onClose} />
    case 'banList':
      return <BanListDialog key={key} onClose={onClose} />
    case 'registeredUsers':
      return <RegisteredUsersDialog key={key} onClose={onClose} />
    case 'userInfo':
      return <UserInfoDialog key={key} session={d.session} onClose={onClose} />
    case 'comment':
      return <CommentEditorDialog key={key} session={d.session} onClose={onClose} />
    case 'avatar':
      return <AvatarUploaderDialog key={key} onClose={onClose} />
    case 'voiceTargets':
      return (
        <VoiceTargetsEditorDialog
          key={key}
          targets={props.voiceTargets}
          onTargetsChange={props.onVoiceTargetsChange}
          bindings={props.bindings}
          onBindingsChange={props.onBindingsChange}
          onClose={onClose}
        />
      )
    case 'serverInfo':
      return <ServerInfoDialog key={key} onClose={onClose} {...(props.fetchInfo ? { fetchInfo: props.fetchInfo } : {})} />
    case 'identity':
      return <IdentityDialog key={key} onClose={onClose} />
    default: {
      const never: never = d
      void never
      return null
    }
  }
}
