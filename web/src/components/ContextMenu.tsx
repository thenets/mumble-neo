// PLACEHOLDER: replaced by the admin agent (Wave 2, agent 11), whose
// components/ContextMenu.tsx wins on merge. It exists so the core UI compiles
// and its context menus can be exercised before that lands.
//
// Contract: rendered once by App.tsx; reads state/contextMenu.ts
// (useContextMenu / hideContextMenu).

import { useEffect, useRef } from 'react'
import { hideContextMenu, useContextMenu } from '../state/contextMenu'

export function ContextMenu() {
  const menu = useContextMenu()
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) hideContextMenu()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hideContextMenu()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', hideContextMenu)
    ref.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', hideContextMenu)
    }
  }, [menu])

  if (!menu) return null
  const left = Math.max(4, Math.min(menu.x, window.innerWidth - 228))
  const top = Math.max(4, Math.min(menu.y, window.innerHeight - menu.items.length * 34 - 12))
  return (
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      style={{
        position: 'fixed',
        left,
        top,
        zIndex: 60,
        minWidth: 200,
        maxWidth: 224,
        padding: 6,
        background: 'var(--bg-deepest)',
        borderRadius: 'var(--radius)',
        boxShadow: 'var(--shadow)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {menu.items.map((it, i) =>
        'separator' in it ? (
          <div key={i} role="separator" style={{ height: 1, margin: '4px 6px', background: 'rgb(255 255 255 / 0.08)' }} />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            disabled={it.disabled}
            className="context-menu-item"
            style={{
              textAlign: 'left',
              padding: '6px 10px',
              borderRadius: 4,
              color: it.danger ? 'var(--danger)' : undefined,
              opacity: it.disabled ? 0.45 : 1,
              cursor: it.disabled ? 'default' : 'pointer',
            }}
            onClick={() => {
              hideContextMenu()
              it.onSelect()
            }}
          >
            {it.label}
          </button>
        ),
      )}
    </div>
  )
}
