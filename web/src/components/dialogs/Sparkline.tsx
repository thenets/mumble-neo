// A dependency-free inline SVG sparkline: one or two series (a line over a
// faint fill) on a shared scale, stretched to its container's width. It is
// an image to assistive tech (role="img") named by `label`, which should
// summarise the series (serverStatusModel.sparkSummary). Colours come from
// the theme through CSS (serverStatus.css: .ss-spark.is-in / is-out / is-accent).

import { niceCeil, sparkGeometry } from './serverStatusModel'

export type SparkTone = 'in' | 'out' | 'accent' | 'warn'

export interface SparkSeries {
  values: readonly number[]
  tone: SparkTone
}

const W = 120

export function Sparkline({
  series,
  label,
  height = 36,
  ceil,
  floorCeil = 1,
  slots = 60,
  className,
  name,
}: {
  series: SparkSeries[]
  /** The accessible name: what it shows, with min / max / now. */
  label: string
  height?: number
  /** A fixed top of the scale (e.g. 100 for a percentage); else a round number above the maximum. */
  ceil?: number
  /** The least the automatic ceiling may be (so an idle chart is not all noise). */
  floorCeil?: number
  slots?: number
  className?: string
  /** data-sparkline hook for tests. */
  name?: string
}) {
  const max = Math.max(0, ...series.flatMap((s) => s.values))
  const top = ceil ?? niceCeil(max, floorCeil)
  return (
    <svg
      className={`ss-spark${className ? ` ${className}` : ''}`}
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      height={height}
      role="img"
      aria-label={label}
      data-sparkline={name}
      focusable="false"
    >
      <line className="ss-spark__grid" x1="0" x2={W} y1={height / 2} y2={height / 2} vectorEffect="non-scaling-stroke" />
      {series.map((s, i) => {
        const g = sparkGeometry(s.values, W, height, { floor: 0, ceil: top, slots })
        if (!g.line) return null
        return (
          <g key={i} className={`ss-spark__series is-${s.tone}`}>
            <path className="ss-spark__area" d={g.area} />
            <path className="ss-spark__line" d={g.line} vectorEffect="non-scaling-stroke" />
          </g>
        )
      })}
    </svg>
  )
}
