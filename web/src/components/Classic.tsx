// What the UI says about classic Mumble clients (User.bridged, see
// state/classic.ts): the server's bridge does their end-to-end encryption,
// so the server can hear them and whatever they hear.
//
//   ClassicBadge    "Classic" with an open padlock, amber, on the user
//                   (member list, channel tree); its tooltip says why
//   ClassicWarning  the information bar above the conversation while one is
//                   in your channel's audience, with Details… (the
//                   encryption details dialog, which lists them)
//
// Amber, never red (red is your own silenced state) or green (speaking).

import type { User } from '../contracts/domain'
import { useTheme } from '../settings/theme'
import { useApp } from '../state/app'
import { CLASSIC_TOOLTIP, classicAudience } from '../state/classic'
import { openDialog } from '../state/dialogs'
import { shallowArray } from '../state/store'
import { Icon } from './icons'

/** The badge on a classic user; nothing for anyone else. */
export function ClassicBadge({ user }: { user: User }) {
  if (!user.bridged) return null
  return (
    <span className="conv-tag conv-classic" data-classic-badge={user.session} title={CLASSIC_TOOLTIP} role="img" aria-label={`Classic Mumble client. ${CLASSIC_TOOLTIP}`}>
      <Icon name="unlock" size={10} />
      Classic
    </span>
  )
}

/** The not-end-to-end-encrypted information bar; nothing while your audience has no classic user. */
export function ClassicWarning() {
  const audience = useApp(classicAudience, shallowArray)
  const theme = useTheme()
  if (audience.length === 0) return null
  const names = audience.map((u) => u.name).join(', ')
  return (
    <div className={`v-${theme} conv-info conv-info--classic classic-warning`} role="status" data-classic-warning="">
      <span className="conv-info__icon" aria-hidden="true">
        <Icon name="unlock" size={16} />
      </span>
      <span className="conv-info__text">
        <span className="classic-warning__text">
          <strong>Not end-to-end encrypted:</strong> someone here uses a classic Mumble client, so the server can hear this channel.
        </span>{' '}
        <span className="conv-info__who">Classic: {names}.</span>
      </span>
      <button className="v-btn" type="button" onClick={() => openDialog({ kind: 'encryption' })}>
        Details…
      </button>
    </div>
  )
}
