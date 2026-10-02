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
 *
 * The panel is grouped by what the roster knows: in voice, then everyone else
 * connected. Below 1100px the whole thing becomes a drawer rather than
 * disappearing, which is what the previous `display: none` did at 900px — the
 * roster went from visible to unreachable with no control in between.
 */
export function MemberList({ users, channel, channelName, speaking }: Props) {
  const here = usersInChannel(users, channel)
  const talking = here.filter((u) => u.talking)
  const quiet = here.filter((u) => !u.talking)

  return (
    <aside className="members" id="drawer-members" aria-label="Members">
      {talking.length > 0 ? (
        <>
          <div className="member-group-label">In voice — {talking.length}</div>
          {talking.map((u) => (
            <MemberRow key={u.session} user={u} speaking={speaking.has(u.session)} />
          ))}
        </>
      ) : null}

      <div className="member-group-label">
        {talking.length > 0 ? 'Connected — ' : ''}
        {quiet.length === 0 ? `${channelName} — 0` : quiet.length}
      </div>
      {quiet.map((u) => (
        <MemberRow key={u.session} user={u} speaking={speaking.has(u.session)} />
      ))}
      {here.length === 0 ? (
        <div className="member is-empty">Nobody in {channelName} yet</div>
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
