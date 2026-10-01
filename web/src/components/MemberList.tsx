import type { WireUser } from '../net/protocol'
import { usersInChannel } from '../state/store'
import { Avatar } from './Avatar'

interface Props {
  users: WireUser[]
  channel: number
  channelName: string
  speaking: Set<number>
}

/**
 * The member list.
 *
 * Sorted talkers-first inside the group, because who is speaking is the thing a
 * voice user is actually scanning for.
 */
export function MemberList({ users, channel, channelName, speaking }: Props) {
  const here = usersInChannel(users, channel)

  return (
    <aside className="members" aria-label="Members">
      <div className="member-group-label">
        {channelName} — {here.length}
      </div>
      {here.map((u) => (
        <MemberRow key={u.session} user={u} speaking={speaking.has(u.session)} />
      ))}
      {here.length === 0 ? (
        <div className="member" style={{ color: 'var(--text-faint)' }}>
          Nobody here yet
        </div>
      ) : null}
    </aside>
  )
}

function MemberRow({ user, speaking }: { user: WireUser; speaking: boolean }) {
  const badge = user.deaf || user.selfDeaf ? 'deafened' : user.mute || user.selfMute ? 'muted' : null
  const classes = ['member']
  if (badge) classes.push('is-deafened')
  if (speaking) classes.push('is-speaking')

  return (
    <div className={classes.join(' ')} title={user.comment || user.name}>
      <Avatar name={user.name} session={user.session} speaking={speaking} badge={badge} />
      <span className="member-name">{user.name}</span>
      {user.recording ? <span className="member-tag" title="Recording">REC</span> : null}
    </div>
  )
}
