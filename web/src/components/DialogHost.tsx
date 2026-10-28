// Renders the dialog requested with openDialog() (state/dialogs.ts). Mount
// once inside <EngineContext.Provider>, next to <ToastHost /> and
// <ContextMenu />. App.tsx does; so does the dialogs lab.
//
// The dialogs read server state from the core store and settings from the
// settings store (the voice-target editor edits settings.voiceTargets), so
// the only prop is fetchInfo, which overrides how ServerInfo loads
// /api/v1/info.

import type { InfoResponse } from '../contracts/api'
import { closeDialog, useDialog } from '../state/dialogs'
import { AclEditorDialog } from './dialogs/AclEditorDialog'
import { AvatarUploaderDialog } from './dialogs/AvatarUploaderDialog'
import { BanListDialog } from './dialogs/BanListDialog'
import { ChannelEditDialog } from './dialogs/ChannelEditDialog'
import { ChannelLinkDialog } from './dialogs/ChannelLinkDialog'
import { CommentEditorDialog } from './dialogs/CommentEditorDialog'
import { EncryptionDialog } from './dialogs/EncryptionDialog'
import { IdentityDialog } from './dialogs/IdentityDialog'
import { KickBanDialog } from './dialogs/KickBanDialog'
import { RegisteredUsersDialog } from './dialogs/RegisteredUsersDialog'
import { ServerInfoDialog } from './dialogs/ServerInfoDialog'
import { ServerStatusDialog } from './dialogs/ServerStatusDialog'
import { UserInfoDialog } from './dialogs/UserInfoDialog'
import { VoiceTargetsEditorDialog } from './dialogs/VoiceTargetsEditorDialog'

export interface DialogHostProps {
  fetchInfo?: () => Promise<InfoResponse>
}

export function DialogHost(props: DialogHostProps = {}) {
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
      return <AvatarUploaderDialog key={key} file={d.file} onClose={onClose} />
    case 'voiceTargets':
      return <VoiceTargetsEditorDialog key={key} onClose={onClose} />
    case 'serverInfo':
      return <ServerInfoDialog key={key} onClose={onClose} {...(props.fetchInfo ? { fetchInfo: props.fetchInfo } : {})} />
    case 'identity':
      return <IdentityDialog key={key} onClose={onClose} />
    case 'encryption':
      return <EncryptionDialog key={key} onClose={onClose} />
    case 'serverStatus':
      return <ServerStatusDialog key={key} onClose={onClose} />
    default: {
      const never: never = d
      void never
      return null
    }
  }
}
