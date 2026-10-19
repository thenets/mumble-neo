// Wave 2 (agent 10: UI core) owns this file.
//
// Long press (touch / pen) as the context-menu gesture on devices without a
// right button. Mouse input keeps using the native contextmenu event.

import { useRef } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

const HOLD_MS = 500
const SLOP_PX = 10

export function useLongPress(onLongPress: (point: { clientX: number; clientY: number }) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const fired = useRef(false)

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    start.current = null
  }

  return {
    onPointerDown(e: ReactPointerEvent) {
      if (e.pointerType === 'mouse') return
      fired.current = false
      start.current = { x: e.clientX, y: e.clientY }
      const point = { clientX: e.clientX, clientY: e.clientY }
      timer.current = setTimeout(() => {
        fired.current = true
        timer.current = null
        onLongPress(point)
      }, HOLD_MS)
    },
    onPointerMove(e: ReactPointerEvent) {
      const s = start.current
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > SLOP_PX) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    /** Swallow the click that ends a long press. */
    onClickCapture(e: { preventDefault(): void; stopPropagation(): void }) {
      if (fired.current) {
        fired.current = false
        e.preventDefault()
        e.stopPropagation()
      }
    },
  }
}
