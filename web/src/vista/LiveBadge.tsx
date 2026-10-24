// LIVE: someone is sharing their screen. The glossy red-orange pill goes
// beside their name; the round corner badge goes inside their avatar tile
// (the tile must be position: relative, as .v-tile is).

import { ScreenGlyph } from './icons'

export interface LiveBadgeProps {
  /** 'pill' (beside a name) or 'corner' (on an avatar tile). Default 'pill'. */
  variant?: 'pill' | 'corner'
  /** Accessible name; default 'Sharing screen'. */
  label?: string
  /**
   * Hide it from assistive tech, when the same fact is already said nearby
   * (the corner badge next to a pill, a status line). Default: true for the
   * corner, false for the pill.
   */
  decorative?: boolean
  /** The 20px corner badge of the phone layout's larger tiles. */
  large?: boolean
}

export function LiveBadge({ variant = 'pill', label = 'Sharing screen', decorative, large = false }: LiveBadgeProps) {
  const hidden = decorative ?? variant === 'corner'
  const a11y = hidden ? { 'aria-hidden': true as const } : { role: 'img', 'aria-label': label }
  if (variant === 'corner') {
    return (
      <span className={`v-live-corner${large ? ' v-live-corner--lg' : ''}`} {...a11y}>
        <ScreenGlyph size={large ? 11 : 10} />
      </span>
    )
  }
  return (
    <span className="v-live" {...a11y}>
      <ScreenGlyph />
      LIVE
    </span>
  )
}
