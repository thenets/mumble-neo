// The app logo: the glass microphone on the blue tile, drawn like
// design/icons/art.mjs draws the app icon. Decorative (aria-hidden): the
// heading or title beside it carries the name.

import { useId } from 'react'
import { LOGO_ACCENT, LOGO_GLOW, LOGO_MARK } from './logo'

const { cradle, stroke, capsule } = LOGO_MARK

/** The mark's two shapes in one paint; `inset` shrinks both, for the rim's mask. */
function Mark({ body, cap = body, weight = stroke, inset = 0 }: { body: string; cap?: string; weight?: number; inset?: number }) {
  return (
    <>
      <path d={cradle} fill="none" stroke={body} strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" />
      <rect x={capsule.x + inset} y={capsule.y + inset} width={capsule.width - 2 * inset} height={capsule.height - 2 * inset} rx={capsule.rx - inset} fill={cap} />
    </>
  )
}

/** `flat` is the small-size drawing (32px and less): a larger, heavier mark without the glass. */
export function AppLogo({ size, flat = false, className }: { size: number; flat?: boolean; className?: string }) {
  const id = useId()
  const url = (name: string) => `url(#${id}${name})`
  const tile = { x: 40, y: 40, width: 944, height: 944, rx: 217 }
  return (
    <svg className={className} width={size} height={size} viewBox="40 40 944 944" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}glow`} cx=".18" cy=".88" r=".62">
          <stop offset="0" stopColor={LOGO_GLOW} stopOpacity=".6" />
          <stop offset="1" stopColor={LOGO_GLOW} stopOpacity="0" />
        </radialGradient>
        {flat ? null : (
          <>
            <linearGradient id={`${id}shine`} x1=".2" y1="0" x2=".62" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity=".28" />
              <stop offset=".55" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${id}edge`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity=".6" />
              <stop offset=".25" stopColor="#fff" stopOpacity=".14" />
              <stop offset="1" stopColor="#fff" stopOpacity=".1" />
            </linearGradient>
            <linearGradient id={`${id}body`} gradientUnits="userSpaceOnUse" x1="88" y1="10" x2="16" y2="84">
              <stop offset="0" stopColor="#fff" stopOpacity=".78" />
              <stop offset="1" stopColor="#fff" />
            </linearGradient>
            <linearGradient id={`${id}rim`} gradientUnits="userSpaceOnUse" x1="14" y1="8" x2="74" y2="88">
              <stop offset="0" stopColor="#fff" stopOpacity=".92" />
              <stop offset=".5" stopColor="#fff" stopOpacity=".18" />
              <stop offset="1" stopColor="#fff" stopOpacity=".7" />
            </linearGradient>
            <mask id={`${id}mask`} maskUnits="userSpaceOnUse" x="0" y="0" width="96" height="96">
              <Mark body="#fff" />
              <Mark body="#000" weight={stroke - 1.6} inset={0.8} />
            </mask>
            <filter id={`${id}blur`} x="-40%" y="-40%" width="180%" height="190%">
              <feGaussianBlur stdDeviation="4" />
            </filter>
          </>
        )}
      </defs>
      <rect {...tile} fill={LOGO_ACCENT} />
      <rect {...tile} fill={url('glow')} />
      {flat ? (
        <g transform="translate(512 512) scale(7.4) translate(-48 -48.25)">
          <Mark body="#fff" weight={15} />
        </g>
      ) : (
        <>
          <rect {...tile} fill={url('shine')} />
          <rect x="43" y="43" width="938" height="938" rx="214" fill="none" stroke={url('edge')} strokeWidth="6" />
          <g transform="translate(512 512) scale(5.95) translate(-48 -48.25)">
            <g transform="translate(0 7)" opacity=".5" filter={url('blur')}>
              <Mark body="#04213F" weight={stroke - 1} inset={0.5} />
            </g>
            <Mark body={url('body')} cap="#fff" />
            <rect width="96" height="96" fill={url('rim')} mask={url('mask')} />
          </g>
        </>
      )}
    </svg>
  )
}

/** The app's 16px icon, for title bars. */
export function AppIcon({ size = 16 }: { size?: number }) {
  return <AppLogo className="v-glass__icon" size={size} flat />
}
