// The member list: who is in your channel, talkers first (who is speaking
// is what a voice user scans for), then whoever listens in. Below 1100px the
// panel becomes a drawer rather than disappearing.

import { memo } from 'react'
import type { User } from '../contracts/domain'
import { selfUser, useApp } from '../state/app'
import { showContextMenu } from '../state/contextMenu'
import { useEngine } from '../state/engine'
import { shallowArray } from '../state/store'
import { useTalking, useTalkingAll } from '../state/talking'
import { compareUsers } from '../state/tree'
import { Avatar } from './Avatar'
import { UserStateIcons } from './ChannelTree'
import { userMenu } from './menus'
import { ShareBadge } from './ShareBadge'
import { useLongPress } from './useLongPress'

export function MemberList() {
  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const channelName = useApp((s) => (channelId === null ? '' : (s.channels.get(channelId)?.name ?? '')))
  const here = useApp(
    (s) => [...s.users.values()].filter((u) => u.channel === channelId).sort(compareUsers),
    shallowArray,
  )
  const listeners = useApp(
    (s) => [...s.users.values()].filter((u) => channelId !== null && u.channel !== channelId && u.listening.includes(channelId)).sort(compareUsers),
    shallowArray,
  )
  const talking = useTalkingAll()
  const loud = here.filter((u) => talking.has(u.session))
  const quiet = here.filter((u) => !talking.has(u.session))

  return (
    <aside className="members" aria-label="Members">
      {loud.length > 0 ? (
        <>
          <div className="member-group-label">Speaking — {loud.length}</div>
          {loud.map((u) => (
            <MemberRow key={u.session} user={u} />
          ))}
        </>
      ) : null}
      <div className="member-group-label">
        {channelName || 'Channel'} — {quiet.length}
      </div>
      {quiet.map((u) => (
        <MemberRow key={u.session} user={u} />
      ))}
      {here.length === 0 ? <div className="member is-empty">Nobody here yet</div> : null}
      {listeners.length > 0 ? (
        <>
          <div className="member-group-label">Listening — {listeners.length}</div>
          {listeners.map((u) => (
            <MemberRow key={u.session} user={u} listener />
          ))}
        </>
      ) : null}
    </aside>
  )
}

const MemberRow = memo(function MemberRow({ user, listener }: { user: User; listener?: boolean }) {
  const engine = useEngine()
  const own = useApp((s) => s.session === user.session)
  const speaking = useTalking(user.session) !== null
  const deaf = user.deaf || user.selfDeaf
  const muted = user.mute || user.selfMute
  const menu = (p: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showContextMenu(p, () => userMenu(engine, user.session, { x: p.clientX, y: p.clientY }))
  const longPress = useLongPress(menu)
  const cls = ['member']
  if (deaf) cls.push('is-deafened')
  else if (muted || user.suppress) cls.push('is-muted')
  if (speaking) cls.push('is-speaking')
  if (own) cls.push('is-self')
  if (listener) cls.push('is-listener')

  return (
    <div
      className={cls.join(' ')}
      data-member-session={user.session}
      title={user.comment || user.name}
      tabIndex={0}
      onContextMenu={(e) => menu(e)}
      onKeyDown={(e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          const r = e.currentTarget.getBoundingClientRect()
          menu({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => e.preventDefault() })
        }
      }}
      {...longPress}
    >
      <Avatar
        name={user.name}
        session={user.session}
        avatarHash={user.avatarHash}
        speaking={speaking}
        badge={deaf ? 'deafened' : muted ? 'muted' : user.suppress ? 'suppressed' : null}
        own={own}
      />
      <span className="member-name">
        {user.name}
        {own ? <span className="member-you"> (you)</span> : null}
      </span>
      {user.suppress && !deaf && !muted ? (
        <span className="member-tag" title="Suppressed: no Speak permission here, or a moderator suppressed them">
          suppressed
        </span>
      ) : null}
      {user.recording ? (
        <span className="member-tag" title="Recording this conversation">
          REC
        </span>
      ) : null}
      <ShareBadge user={user} own={own} />
      <UserStateIcons
        user={{ ...user, selfMute: false, selfDeaf: false, mute: false, deaf: false, suppress: false, recording: false }}
        own={own}
      />
    </div>
  )
})
