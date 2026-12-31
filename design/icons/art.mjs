// The Mumble Neo logo as SVG strings: the glass microphone on the blue tile.
// design/icons/icons.mjs, android/scripts/icons.mjs and ios/scripts/icons.mjs
// all draw from here, so the mark has one definition.
//
// The mark lives in a 96x96 box: a solid capsule, and one round-capped stroke
// for the cradle and the stem.

export const ACCENT = '#0B6BCB' // the tile, and the mark on a light ground
export const INK = '#0A2540' // the wordmark and the dark ground
export const TINT = '#9AD2FF' // the mark on a dark ground
export const GLOW = '#76E2A0' // the aurora in the tile's lower left corner

export const MARK = {
  box: 96,
  cradle: 'M22 41 A26 26 0 0 0 74 41 M48 67 V83',
  stroke: 13,
  capsule: { x: 36, y: 7, width: 24, height: 46, rx: 12 },
}

const capsule = (fill, inset = 0) => {
  const c = MARK.capsule
  return `<rect x="${c.x + inset}" y="${c.y + inset}" width="${c.width - 2 * inset}" height="${c.height - 2 * inset}" rx="${c.rx - inset}" fill="${fill}"/>`
}
const cradle = (paint, width) =>
  `<path d="${MARK.cradle}" fill="none" stroke="${paint}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`

/** The mark in one flat colour (small sizes, one-colour uses), in the 96 box. */
export function flatMark(color = '#fff', weight = MARK.stroke) {
  return cradle(color, weight) + capsule(color)
}

/**
 * The mark as glass, in the 96 box: a soft shadow, a body that thins toward
 * the upper right, a sheen from the top and a bright rim. `id` prefixes the
 * gradient ids, so two marks can share one document.
 */
export function glassMark({ id = 'mk', color = '#fff', top = 0.78, sheen = 0, shadow = '#04213F', shadowOpacity = 0.5 } = {}) {
  const w = MARK.stroke
  return `<defs>
    <linearGradient id="${id}b" gradientUnits="userSpaceOnUse" x1="88" y1="10" x2="16" y2="84"><stop offset="0" stop-color="${color}" stop-opacity="${top}"/><stop offset="1" stop-color="${color}" stop-opacity="1"/></linearGradient>
    <linearGradient id="${id}s" gradientUnits="userSpaceOnUse" x1="0" y1="7" x2="0" y2="89"><stop offset="0" stop-color="#fff" stop-opacity="${sheen}"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <linearGradient id="${id}r" gradientUnits="userSpaceOnUse" x1="14" y1="8" x2="74" y2="88"><stop offset="0" stop-color="#fff" stop-opacity=".92"/><stop offset=".5" stop-color="#fff" stop-opacity=".18"/><stop offset="1" stop-color="#fff" stop-opacity=".7"/></linearGradient>
    <mask id="${id}m" maskUnits="userSpaceOnUse" x="0" y="0" width="96" height="96">${cradle('#fff', w)}${capsule('#fff')}${cradle('#000', w - 1.6)}${capsule('#000', 0.8)}</mask>
    <filter id="${id}f" x="-40%" y="-40%" width="180%" height="190%"><feGaussianBlur stdDeviation="4"/></filter>
  </defs>
  <g transform="translate(0 7)" opacity="${shadowOpacity}" filter="url(#${id}f)">${cradle(shadow, w - 1)}${capsule(shadow, 0.5)}</g>
  ${cradle(`url(#${id}b)`, w)}${cradle(`url(#${id}s)`, w)}
  ${capsule(color)}${capsule(`url(#${id}s)`)}
  <rect x="0" y="0" width="96" height="96" fill="url(#${id}r)" mask="url(#${id}m)"/>`
}

/** The gradients `tile()` paints with. Put it once in the document's <defs>. */
export function tileDefs(id = 'tile') {
  return `<radialGradient id="${id}glow" cx=".18" cy=".88" r=".62"><stop offset="0" stop-color="${GLOW}" stop-opacity=".6"/><stop offset="1" stop-color="${GLOW}" stop-opacity="0"/></radialGradient>
    <linearGradient id="${id}shine" x1=".2" y1="0" x2=".62" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <linearGradient id="${id}edge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset=".25" stop-color="#fff" stop-opacity=".14"/><stop offset="1" stop-color="#fff" stop-opacity=".1"/></linearGradient>`
}

/** The blue tile: `rx: 0` and `edge: false` give a full-bleed square (Android, iOS). */
export function tile({ x = 40, y = 40, size = 944, rx = 217, id = 'tile', shine = true, edge = true } = {}) {
  const r = (fill, extra = '') => `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${rx}" fill="${fill}"${extra}/>`
  const e = 3
  return (
    r(ACCENT) + r(`url(#${id}glow)`) + (shine ? r(`url(#${id}shine)`) : '') +
    (edge ? `<rect x="${x + e}" y="${y + e}" width="${size - 2 * e}" height="${size - 2 * e}" rx="${rx - e}" fill="none" stroke="url(#${id}edge)" stroke-width="${2 * e}"/>` : '')
  )
}

/** The mark placed on a canvas: its 96 box scaled by `scale`, centred on (cx, cy). */
export function placeMark(inner, { cx = 512, cy = 512, scale = 5.95 } = {}) {
  return `<g transform="translate(${cx} ${cy}) scale(${scale}) translate(-48 -48.25)">${inner}</g>`
}

/**
 * The app icon on a 1024 canvas. `dot` adds a status dot, `grey` the offline
 * look; `small` (tray, 16-32 px) draws a larger flat mark with a heavier stroke.
 */
export function iconSvg({ dot = null, grey = false, small = false } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    ${tileDefs()}
    <filter id="grey"><feColorMatrix type="saturate" values="0.1"/><feComponentTransfer><feFuncA type="linear" slope=".85"/></feComponentTransfer></filter>
  </defs>
  <g ${grey ? 'filter="url(#grey)"' : ''}>
    ${tile({ shine: !small, edge: !small })}
    ${small ? placeMark(flatMark('#fff', 15), { scale: 7.4 }) : placeMark(glassMark())}
  </g>
  ${dot ? `<circle cx="790" cy="790" r="210" fill="${dot}" stroke="${INK}" stroke-width="56"/>` : ''}
</svg>`
}
