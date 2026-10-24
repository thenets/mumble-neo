// The LIVE badge on a user who shares their screen, in the channel tree and
// the member list: the glossy red-orange Vista pill (.v-live). Not green:
// green means speaking and nothing else. The badge is an action, Watch,
// where the sharer is in your channel and this browser can decode VP9.
// Anywhere else it is a plain tag that says why it cannot be watched.

import type { User } from '../contracts/domain'
import { useApp } from '../state/app'
import { useEngine } from '../state/engine'
import { startWatching, stopWatching, useShareSupport, watchBlocker } from '../state/share'
import { useUi } from '../state/ui'
import { ScreenGlyph } from '../vista/icons'

export function ShareBadge({ user, own }: { user: User; own: boolean }) {
  const engine = useEngine()
  const support = useShareSupport()
  const blocked = useApp((s) => watchBlocker(s, user.session, support))
  const watching = useUi((s) => s.viewing === user.session)
  if (!user.screenShare) return null
  const audio = user.screenShare.audioChannels > 0 ? (user.screenShare.hasAudio ? ', with audio' : ', audio paused') : ''
  // The declared rate tells the mode apart: high quality is 5 fps at most.
  const fps = user.screenShare.framerate
  const how = fps > 0 ? ` at ${fps} fps${fps <= 5 ? ' (high quality)' : ''}` : ''

  if (own || blocked) {
    return (
      <span
        className={`live-badge v-live conv-live is-static${own ? ' is-own' : ''}`}
        title={own ? `You are sharing your screen${how}` : `Sharing their screen${how}${audio}. ${blocked}`}
      >
        <ScreenGlyph />
        LIVE
      </span>
    )
  }
  return (
    <button
      className={`live-badge v-live conv-live${watching ? ' is-watching' : ''}`}
      type="button"
      data-share-badge={user.session}
      aria-pressed={watching}
      aria-label={watching ? `Stop watching ${user.name}’s screen` : `Watch ${user.name}’s screen`}
      title={watching ? 'Watching: click to stop' : `Sharing their screen${how}${audio}: click to watch`}
      onClick={(e) => {
        e.stopPropagation()
        if (watching) stopWatching(engine)
        else startWatching(engine, user.session)
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <ScreenGlyph />
      LIVE
    </button>
  )
}
