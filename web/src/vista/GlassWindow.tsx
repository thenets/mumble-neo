// An Aero glass window: translucent blurred frame with tint, glare,
// prismatic rim and colour leak, a title bar with the app icon and caption
// buttons, an optional toolbar row on the glass, and the client area (light
// or dark) holding `children`. The client follows the app's theme (Settings >
// Appearance) unless `client` forces one; a dark window gets the darker,
// smokier glass frame (.v-glass--dark).
//
// Caption buttons are real buttons only when they have a handler; without one
// they are drawn but hidden from assistive tech and the tab order (there is
// no OS window to minimise). Ones listed in `disabled` look greyed out, as
// Vista draws a caption button the window does not support. The window is labelled by its title unless an
// aria-label / aria-labelledby is passed.

import { useCallback, useId, useRef, type CSSProperties, type HTMLAttributes, type ReactNode, type Ref } from 'react'
import { AppIcon } from './AppLogo'
import { CaptionGlyph, CaptionGradient } from './icons'
import { useGlassLeak } from './useGlassLeak'
import { useTheme } from '../settings/theme'

export type CaptionKind = 'min' | 'max' | 'close'

const CAPTION_LABEL: Record<CaptionKind, string> = { min: 'Minimize', max: 'Maximize', close: 'Close' }

export interface CaptionButtonsProps {
  /** Which buttons, left to right. Default all three; dialogs use ['close']. */
  kinds?: readonly CaptionKind[]
  onMinimize?: () => void
  onMaximize?: () => void
  onClose?: () => void
  /** Accessible names, e.g. { close: 'Close settings' }. */
  labels?: Partial<Record<CaptionKind, string>>
  /** Drawn greyed out, with no hover or pressed look. */
  disabled?: readonly CaptionKind[]
}

/** The measured min / max / close buttons (25 / 25 / 43 × 17). */
export function CaptionButtons({ kinds = ['min', 'max', 'close'], onMinimize, onMaximize, onClose, labels, disabled }: CaptionButtonsProps) {
  const gradient = useId()
  const handler: Record<CaptionKind, (() => void) | undefined> = { min: onMinimize, max: onMaximize, close: onClose }
  return (
    <div className="v-caps">
      {kinds.map((k) => {
        const off = disabled?.includes(k) ?? false
        const cls = `v-cap v-cap--${k}${off ? ' v-cap--disabled' : ''}`
        const glyph = <CaptionGlyph kind={k} gradient={gradient} />
        const on = off ? undefined : handler[k]
        return on ? (
          <button key={k} type="button" className={cls} aria-label={labels?.[k] ?? CAPTION_LABEL[k]} title={labels?.[k] ?? CAPTION_LABEL[k]} onClick={on}>
            {glyph}
          </button>
        ) : (
          <span key={k} className={cls} aria-hidden="true">
            {glyph}
          </span>
        )
      })}
      <CaptionGradient id={gradient} />
    </div>
  )
}

export interface GlassWindowProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** The title bar text. */
  title: ReactNode
  /** id of the title element (for a dialog's aria-labelledby); generated if absent. */
  titleId?: string
  /** Title bar icon; default the app icon, null for none. */
  icon?: ReactNode
  captions?: readonly CaptionKind[]
  onMinimize?: () => void
  onMaximize?: () => void
  onClose?: () => void
  captionLabels?: Partial<Record<CaptionKind, string>>
  /** Caption buttons drawn greyed out (a window that cannot be minimized or maximized). */
  captionsDisabled?: readonly CaptionKind[]
  /** A row on the glass between the title bar and the client area (address bar, search). */
  toolbar?: ReactNode
  /** Theme of the client area (and the frame's glass). Default: the app's theme. */
  client?: 'light' | 'dark'
  clientClassName?: string
  clientRef?: Ref<HTMLDivElement>
  /** Fill the viewport with the standard margins (position: fixed). */
  fill?: boolean
  /** With `fill`: drop the frame, title bar and glass toolbar and take the whole viewport. */
  maximized?: boolean
  /** Double-clicking the title bar, as on the desktop (usually maximize). */
  onTitleDoubleClick?: () => void
  /** Colour leak from the client area into the frame. Default on. */
  leak?: boolean
  /** The glass tint colour (default --v-glass-tint). */
  tint?: string
  ref?: Ref<HTMLElement>
  children?: ReactNode
}

function assign<T>(r: Ref<T> | undefined, v: T | null) {
  if (typeof r === 'function') r(v)
  else if (r) r.current = v
}

export function GlassWindow({
  title,
  titleId,
  icon,
  captions = ['min', 'max', 'close'],
  onMinimize,
  onMaximize,
  onClose,
  captionLabels,
  captionsDisabled,
  toolbar,
  client: clientTheme,
  clientClassName,
  clientRef,
  fill = false,
  maximized = false,
  onTitleDoubleClick,
  leak = true,
  tint,
  ref,
  className,
  style,
  children,
  ...rest
}: GlassWindowProps) {
  const theme = useTheme()
  const client = clientTheme ?? theme
  const autoId = useId()
  const tid = titleId ?? `${autoId}-title`
  const frameRef = useRef<HTMLElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const leakRef = useRef<HTMLDivElement | null>(null)
  useGlassLeak(frameRef, innerRef, leakRef, { enabled: leak && !maximized })

  const setFrame = useCallback(
    (el: HTMLElement | null) => {
      frameRef.current = el
      assign(ref, el)
    },
    [ref],
  )
  const setClient = useCallback(
    (el: HTMLDivElement | null) => {
      innerRef.current = el
      assign(clientRef, el)
    },
    [clientRef],
  )

  const labelled = rest['aria-label'] !== undefined || rest['aria-labelledby'] !== undefined
  const cls = ['v-glass', client === 'dark' ? 'v-glass--dark' : '', fill ? 'v-glass--fill' : '', fill && maximized ? 'v-glass--max' : '', className ?? ''].filter(Boolean).join(' ')
  const frameStyle = tint ? ({ ...style, '--v-glass-tint': tint } as CSSProperties) : style

  return (
    <section ref={setFrame} className={cls} style={frameStyle} aria-labelledby={labelled ? undefined : tid} {...rest}>
      <div className="v-glass__tint" aria-hidden="true" />
      <div className="v-glass__glare" aria-hidden="true" />
      {leak ? <div className="v-glass__leak" ref={leakRef} aria-hidden="true" /> : null}
      <div className="v-glass__titlebar" onDoubleClick={onTitleDoubleClick}>
        {icon === undefined ? <AppIcon /> : icon}
        <span id={tid} className="v-glass__title">
          {title}
        </span>
        {captions.length ? (
          <CaptionButtons kinds={captions} onMinimize={onMinimize} onMaximize={onMaximize} onClose={onClose} labels={captionLabels} disabled={captionsDisabled} />
        ) : null}
      </div>
      {toolbar ? <div className={`v-glass__toolbar v-${client}`}>{toolbar}</div> : null}
      <div ref={setClient} className={`v-glass__client v-${client}${clientClassName ? ` ${clientClassName}` : ''}`}>
        {children}
      </div>
    </section>
  )
}
