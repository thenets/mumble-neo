// The member list: who is in your channel, in a steady order (by name,
// yourself last; speaking never moves anyone, the ring shows who talks), then
// whoever listens in. Each member is a
// tile: the avatar with the speaking ring and, while they share their
// screen, the LIVE corner badge; the name with the LIVE pill (Watch); a status
// line with the voice orb (grey, green while speaking); a red mic when muted.
// Click picks the member (the Whisper menu offers "Whisper to" them); the
// context menu has the rest. Below 1100px the pane becomes a drawer.

import { memo } from 'react'
import type { User } from '../contracts/domain'
import { selfUser, useApp } from '../state/app'
import { showContextMenu } from '../state/contextMenu'
import { useEngine } from '../state/engine'
import { shallowArray } from '../state/store'
import { useTalking } from '../state/talking'
import { compareMembers, compareUsers } from '../state/tree'
import { selectUser, useUi } from '../state/ui'
import { Avatar } from './Avatar'
import { ClassicBadge } from './Classic'
import { UserStateIcons } from './ChannelTree'
import { userMenu } from './menus'
import { ShareBadge } from './ShareBadge'
import { CameraBadge } from './Camera'
import { useLongPress } from './useLongPress'

export function MemberList() {
  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const here = useApp(
    (s) => [...s.users.values()].filter((u) => u.channel === channelId).sort(compareMembers(s.session)),
    shallowArray,
  )
  const listeners = useApp(
    (s) => [...s.users.values()].filter((u) => channelId !== null && u.channel !== channelId && u.listening.includes(channelId)).sort(compareUsers),
    shallowArray,
  )

  return (
    <aside className="conv-members members" aria-label="Members">
      <h2 className="conv-pane__title">In this channel</h2>
      <div className="conv-members__list">
        {here.map((u) => (
          <MemberRow key={u.session} user={u} />
        ))}
        {here.length === 0 ? <div className="conv-members__empty">Nobody here yet</div> : null}
        {listeners.length > 0 ? (
          <>
            <h3 className="v-group-head conv-members__group">Listening — {listeners.length}</h3>
            {listeners.map((u) => (
              <MemberRow key={u.session} user={u} listener />
            ))}
          </>
        ) : null}
      </div>
    </aside>
  )
}

/**
 * The status line under a member's name. Self-deafen does not mute, so a
 * self-deafened member can be "Muted · deafened" or even "Speaking · deafened".
 */
export function memberStatus(u: User, speaking: boolean, listener: boolean): string {
  const sharing = u.screenShare ? ' · sharing screen' : ''
  if (u.deaf) return `Deafened by the server${sharing}`
  const deaf = u.selfDeaf ? ' · deafened' : ''
  if (u.mute) return `Muted by the server${deaf}${sharing}`
  if (u.selfMute) return `Muted${deaf}${sharing}`
  if (u.suppress) return `Suppressed${deaf}${sharing}`
  if (speaking) return `Speaking${deaf}${sharing}`
  if (u.selfDeaf) return `Deafened${sharing}`
  if (listener) return 'Listening in'
  return u.screenShare ? 'Sharing screen' : 'Not speaking'
}

const MemberRow = memo(function MemberRow({ user, listener = false }: { user: User; listener?: boolean }) {
  const engine = useEngine()
  const own = useApp((s) => s.session === user.session)
  const speaking = useTalking(user.session) !== null
  const selected = useUi((s) => s.selectedUser === user.session)
  const deaf = user.deaf || user.selfDeaf
  const muted = user.mute || user.selfMute
  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showContextMenu(p, () => userMenu(engine, user.session, { x: p.clientX, y: p.clientY }))
  const longPress = useLongPress(menu)
  const cls = ['member', 'v-row', 'conv-member']
  if (deaf) cls.push('is-deafened')
  else if (muted || user.suppress) cls.push('is-muted')
  if (speaking) cls.push('is-speaking')
  if (own) cls.push('is-self')
  if (listener) cls.push('is-listener')
  if (selected) cls.push('is-selected')

  return (
    <div
      className={cls.join(' ')}
      data-member-session={user.session}
      title={user.comment || user.name}
      tabIndex={0}
      aria-current={selected || undefined}
      onClick={() => selectUser(user.session)}
      onContextMenu={(e) => menu(e)}
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          const r = e.currentTarget.getBoundingClientRect()
          menu({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => e.preventDefault() })
        } else if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          selectUser(user.session)
        }
      }}
      {...longPress}
    >
      <Avatar name={user.name} session={user.session} avatarHash={user.avatarHash} speaking={speaking} live={Boolean(user.screenShare)} />
      <div className="conv-member__text">
        <div className="conv-member__name">
          <span className="conv-member__label">
            {user.name}
            {own ? <span className="conv-member__you"> (you)</span> : null}
          </span>
          <ShareBadge user={user} own={own} />
          <CameraBadge user={user} own={own} />
          <ClassicBadge user={user} />
          {user.recording ? (
            <span className="conv-tag" title="Recording this conversation">
              REC
            </span>
          ) : null}
        </div>
        <div className="conv-member__status">
          <span className={`v-orb v-orb--voice${speaking ? ' is-speaking' : ''}`} aria-hidden="true" />
          <span className="conv-member__status-text">{memberStatus(user, speaking, listener)}</span>
        </div>
      </div>
      <UserStateIcons user={{ ...user, recording: false }} />
    </div>
  )
})
