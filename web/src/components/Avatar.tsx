import { colorFor, initials } from './avatar'

interface Props {
  name: string
  session: number
  speaking?: boolean
  /** Shown on the corner: muted, deafened, or nothing. */
  badge?: 'muted' | 'deafened' | null
  large?: boolean
}

/**
 * An avatar with a speaking ring and a state badge.
 *
 * The ring is the fastest signal in a voice UI, so it is the one animated thing
 * here; everything else is static to keep the list calm.
 */
export function Avatar({ name, session, speaking, badge, large }: Props) {
  return (
    <div
      className={`avatar${large ? ' is-large' : ''}`}
      style={{ background: colorFor(session) }}
      aria-hidden="true"
    >
      {initials(name)}
      <span className={`avatar-ring${speaking ? ' is-visible' : ''}`} />
      {badge ? (
        <span className="avatar-badge" title={badge === 'muted' ? 'Muted' : 'Deafened'}>
          {badge === 'muted' ? '🔇' : '🔕'}
        </span>
      ) : null}
    </div>
  )
}
